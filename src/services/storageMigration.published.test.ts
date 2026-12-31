import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import type { NonSharedBuffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import * as os from 'node:os'
import { basename, dirname, join } from 'node:path'
import { discoverDesktopStorage, initializeDesktopStorage } from '../../desktop/electron/services/desktopStorageStartup'
import { buildSimpleArchive } from '../server/services/expertMarket/testTarBuilder'
import { migrateLocalIndexDatabase } from '../server/services/localIndex/migrations'
import { migrateScheduledRunIndexDatabase } from '../server/services/localIndex/scheduledRunMigrations'
import { migrateSearchContentDatabase } from '../server/services/localIndex/searchContentMigrations'
import { migrateTraceIndexDatabase } from '../server/services/localIndex/traceMigrations'
import { captureSourceFingerprint, serializeSourceFingerprint } from '../server/services/localIndex/sourceFingerprint'
import { LEGACY_FINGERPRINT_PREFIXES, LEGACY_INTERNAL_DIRNAMES, LEGACY_SESSION_PARTITIONS } from '../shared/brandCompatibility'
import { PRODUCT_IDENTITY } from '../utils/productIdentity.generated'
import { buildEchoFlowOwnershipMarker, resolveStorageBinding } from '../utils/echoFlowConfigRoot'
import { acquireStorageWriter, completeStorageMigration, executeStorageMigration, migrateStartupStorage, migrationDirectoryIdentity, prepareStorageMigration, readStorageMigrationStatus, regularIdentity, type StorageMigrationHooks } from './storageMigration'
import { validateStorageSQLite } from './storageMigrationValidation'
import { discoverHeadlessStorageSources } from './storageStartup'

let home: string
let restoreHome: { mockRestore(): void }
const hooks = { platform: 'linux' as const, assertQuiescent: async () => {}, validateSQLite: validateStorageSQLite }
const settings = '{"foreign":{"unknown":true}}\n'

beforeEach(async () => {
  home = await fs.realpath(await fs.mkdtemp(join(os.tmpdir(), 'published-storage-')))
  restoreHome = spyOn(os, 'homedir').mockReturnValue(home)
})

afterEach(async () => {
  restoreHome.mockRestore()
  await fs.rm(home, { recursive: true, force: true })
})

async function fixture(parent = '.claude', name: string = LEGACY_INTERNAL_DIRNAMES[0]) {
  const shared = join(home, parent)
  const directory = join(shared, name)
  const db = join(directory, 'db')
  await fs.mkdir(db, { recursive: true })
  await fs.mkdir(join(directory, 'diagnostics'))
  await fs.writeFile(join(directory, 'diagnostics', 'electron-host.log'), '[local-index] opened\n')
  await fs.writeFile(join(shared, 'settings.json'), settings)
  const index = join(db, 'index-v1.sqlite')
  const search = join(db, 'search-index-v1.sqlite')
  const local = new Database(index)
  try {
    // The published 0.7.7 database ends at migration 8.
    migrateLocalIndexDatabase({
      prepare: sql => local.prepare(sql),
      transaction: operation => local.transaction(operation),
      exec(sql) {
        if (local.query<{ user_version: number }, []>('PRAGMA user_version').get()!.user_version < 8) local.exec(sql)
      },
    })
    local.exec("INSERT INTO schema_meta VALUES ('unknown-key', 'preserved')")
  } finally { local.close() }
  const content = new Database(search)
  try { migrateSearchContentDatabase(content) } finally { content.close() }
  const binding = resolveStorageBinding({ env: {}, roots: [join(home, 'current')] })
  const sources = [{ directory, markerRoot: shared, destination: 'echoflow-code', ownership: 'legacy-internal' as const }]
  return { shared, directory, index, search, binding, sources, hooks }
}

test.each(['absent', 'present'])('0.7.7 nested indexes prove the published subtree with device store %s', async savedDevices => {
  const f = await fixture()
  const sources = await discoverHeadlessStorageSources(f.binding)
  expect(sources).toEqual(f.sources)
  const files = ['db/index-v1.sqlite', 'db/search-index-v1.sqlite', 'diagnostics/electron-host.log']
  if (savedDevices === 'present') {
    files.push('public-access-devices.json')
    await fs.writeFile(join(f.directory, 'public-access-devices.json'), '{"version":1,"devices":[],"extra":true}')
  }
  const originals = await Promise.all(files.map(file => fs.readFile(join(f.directory, file))))
  expect((await prepareStorageMigration({ binding: f.binding, sources })).files).toBe(files.length)
  expect(await fs.exists(f.binding.root)).toBe(false)
  const result = await executeStorageMigration({ binding: f.binding, sources, hooks })
  expect(result.state, result.issues.join('\n')).toBe('validation-required')
  expect((await completeStorageMigration(f.binding, result.id!, hooks)).state).toBe('ready')
  for (const [i, file] of files.entries()) {
    expect(await fs.readFile(join(f.binding.internalDir, file))).toEqual(originals[i])
  }
  expect(await fs.readdir(f.shared)).toEqual(['settings.json'])
  expect(await fs.readFile(join(f.shared, 'settings.json'), 'utf8')).toBe(settings)
})

test.each([
  '{"version":1,"devices":[{}]}',
  '{"version":1,"devices":[],"schemaVersion":99}',
  '{"version":1,"devices":[],"extension":"\xff"}',
  '{"version":0,"devices":[]}',
])('cold JSON migration rejects an unusable or unproven 0.7.7 device store: %s', async value => {
  const f = await fixture()
  const file = join(f.directory, 'public-access-devices.json')
  const raw = Buffer.from(value, 'latin1')
  await fs.writeFile(file, raw)
  await expect(prepareStorageMigration(f)).rejects.toThrow()
  expect((await executeStorageMigration(f)).state).toBe('blocked')
  expect(await fs.readFile(file)).toEqual(raw)
  expect(await fs.exists(join(f.binding.internalDir, 'public-access-devices.json'))).toBe(false)
})

test('cold JSON migration preserves BOM and extensions in a published 0.7.7 device store', async () => {
  const f = await fixture()
  const raw = Buffer.from('\uFEFF{"version":1,"devices":[],"extension":"旧\uFFFD"}\r\n')
  await fs.writeFile(join(f.directory, 'public-access-devices.json'), raw)
  const result = await executeStorageMigration(f)
  expect(result.state, result.issues.join()).toBe('validation-required')
  expect((await completeStorageMigration(f.binding, result.id!, hooks)).state).toBe('ready')
  expect(await fs.readFile(join(f.binding.internalDir, 'public-access-devices.json'))).toEqual(raw)
})

const emptyVocabulary = { version: 1, terms: [], suggestions: [], dismissed: [], history: null }
const voiceTime = '2026-11-01T00:00:00.000Z'
const voiceTerm = { term: 'EchoFlow', aliases: ['echo flow'], source: 'history', addedAt: voiceTime, future: true }
const voiceSuggestion = { term: 'TypeScript', heardAs: ['type script'], count: 1, lastSeenAt: voiceTime }

test.each(['empty', 'saved'])('0.7.7 migrates the %s voice vocabulary byte-for-byte', async kind => {
  const f = await fixture()
  const name = 'voice-vocabulary.json'
  const bytes = JSON.stringify(kind === 'empty' ? emptyVocabulary : {
    version: 1, terms: [voiceTerm], suggestions: [voiceSuggestion], dismissed: ['vite', 'İ'.repeat(64).toLowerCase()],
    history: { lastRunAt: voiceTime, addedCount: 1, future: true }, extension: { keep: true },
  }, null, 2) + '\n'
  await fs.writeFile(join(f.directory, name), bytes, { mode: 0o600 })
  const result = await migrateStartupStorage(f)
  expect(result.state, result.issues.join(' ')).toBe('validation-required')
  expect((await completeStorageMigration(f.binding, result.id!, hooks)).state).toBe('ready')
  const copy = join(f.binding.internalDir, name)
  expect(await fs.readFile(copy, 'utf8')).toBe(bytes)
  if (process.platform !== 'win32') expect((await fs.stat(copy)).mode & 0o777).toBe(0o600)
})

const desktopPreferences = {
  schemaVersion: 7,
  sidebar: { projectOrder: [], pinnedProjects: [], hiddenProjects: [] },
  profile: { displayName: PRODUCT_IDENTITY.storageName, avatarFile: null },
  pet: { enabled: false, selectedPetId: 'dada-code', lastSessionId: 'saved-session' },
  voiceInput: { enabled: true, providerId: 'sensevoice-local' },
  extension: { unknown: true },
}

test.each(['opened history', 'atlas', 'single image', 'traces'])('0.7.7 desktop after use preserves %s and unknown preference fields', async kind => {
  const f = await fixture()
  const files = new Map<string, string | Buffer>()
  const preferences = JSON.stringify(desktopPreferences).replace('"unknown":true', '"unknown":90071992547409931')
  files.set('desktop-ui.json', '\uFEFF' + preferences + '\r\n')
  if (kind === 'atlas' || kind === 'single image') {
    const image = await fs.readFile(new URL('../../desktop/src/assets/pets/bubu-fix/spritesheet.webp', import.meta.url))
    const pet = kind === 'atlas'
      ? { spriteVersionNumber: 2, spritesheetPath: 'spritesheet.webp' }
      : { manifestVersion: 1, renderer: { kind: 'single-image', version: 1, imagePath: 'assets/pet.webp' } }
    files.set('pets/saved-pet/pet.json', JSON.stringify({ displayName: 'Saved pet', description: 'Old pet', ...pet }))
    files.set('pets/saved-pet/' + (kind === 'atlas' ? 'spritesheet.webp' : 'assets/pet.webp'), image)
    files.set('profile/avatar.webp', image)
    files.set('desktop-ui.json', preferences.replace('"avatarFile":null', '"avatarFile":"profile/avatar.webp"'))
  }
  if (kind === 'traces') {
    const file = join(f.directory, 'db/trace-index-v1.sqlite')
    const trace = new Database(file)
    try { migrateTraceIndexDatabase(trace) } finally { trace.close() }
    files.set('db/trace-index-v1.sqlite', await fs.readFile(file))
    const event = { id: 'ev', sessionId: 'session-1', timestamp: '2026-10-10', phase: 'request', severity: 'info' }
    files.set('traces/session-1.jsonl', JSON.stringify({ type: 'event', event }) + '\n')
  }
  for (const [name, bytes] of files) {
    await fs.mkdir(dirname(join(f.directory, name)), { recursive: true })
    await fs.writeFile(join(f.directory, name), bytes)
  }
  const result = await executeStorageMigration(f)
  expect(result.state, result.issues.join('\n')).toBe('validation-required')
  expect((await completeStorageMigration(f.binding, result.id!, hooks)).state).toBe('ready')
  for (const [name, bytes] of files) {
    expect((await fs.readFile(join(f.binding.internalDir, name))).equals(Buffer.from(bytes))).toBe(true)
  }
  expect(await fs.readdir(f.shared)).toEqual(['settings.json'])
})

test.each(['future preferences', 'foreign preferences', 'unbound avatar', 'foreign pet', 'escaped image', 'unbound image',
  'extra pet file', 'invalid image', 'unknown renderer', 'trace mismatch', 'future trace schema'])('retains unproven 0.7.7 desktop data for %s', async kind => {
  const f = await fixture()
  const preference = kind === 'future preferences' ? { ...desktopPreferences, schemaVersion: 8 }
    : kind === 'foreign preferences' ? { schemaVersion: 7 } : desktopPreferences
  const bytes = JSON.stringify(preference)
  await fs.writeFile(join(f.directory, 'desktop-ui.json'), bytes)
  if (kind === 'unbound avatar') {
    await fs.mkdir(join(f.directory, 'profile'))
    await fs.writeFile(join(f.directory, 'profile/avatar.jpg'), 'unclaimed')
  } else if (kind === 'trace mismatch') {
    await fs.mkdir(join(f.directory, 'traces'))
    await fs.writeFile(join(f.directory, 'traces/fake.jsonl'), '{"type":"event","event":{"sessionId":"other"}}\n')
  } else if (kind === 'future trace schema') {
    const db = new Database(join(f.directory, 'db/trace-index-v1.sqlite'))
    try {
      migrateTraceIndexDatabase(db)
      db.exec('PRAGMA user_version = 7')
    } finally { db.close() }
  } else if (!kind.endsWith('preferences')) {
    const folder = join(f.directory, 'pets', 'custom')
    await fs.mkdir(folder, { recursive: true })
    const manifest = { displayName: 'Buddy', spriteVersionNumber: 2, spritesheetPath: kind === 'escaped image' ? '../other.webp' : 'pet.webp' }
    if (kind !== 'unbound image') await fs.writeFile(join(folder, 'pet.json'), JSON.stringify(
      kind === 'foreign pet' ? {} : kind === 'unknown renderer' ? { ...manifest, manifestVersion: 2 } : manifest,
    ))
    if (kind === 'extra pet file') await fs.writeFile(join(folder, 'foreign.bin'), 'other')
    await fs.writeFile(join(folder, 'pet.webp'), kind === 'invalid image' ? 'foreign' :
      await fs.readFile(new URL('../../desktop/src/assets/pets/bubu-fix/spritesheet.webp', import.meta.url)))
  }
  await expect(prepareStorageMigration(f)).rejects.toThrow()
  expect(await fs.readFile(join(f.directory, 'desktop-ui.json'), 'utf8')).toBe(bytes)
  expect(await fs.exists(f.binding.root)).toBe(false)
})

const session = 'c38ea77f-18d9-41f2-80e6-b272776fb5c0'
const transcript = join('projects', 'saved-project', session + '.jsonl')
const subagent = join('projects', 'saved-project', session, 'subagents', 'agent-saved.jsonl')
const other = join('projects', 'saved-project', 'b17cd7ef-d217-4bae-8488-222222222222.jsonl')
const workbench = join('agent-teams', createHash('sha256').update(session).digest('hex') + '.json')
const collaboration = join('session-collaboration', 'state.json')
const stopped = {
  version: 1, revision: 1,
  members: { [session]: { sessionId: session, rootSessionId: session, parentSessionId: null, state: 'stopped', stopped: true } },
  messages: [], stopEpochs: { [session]: 1 }, extension: { preserve: true },
}

async function sharedCollaboration(shared: string, state: unknown = stopped) {
  const directory = join(shared, PRODUCT_IDENTITY.configDir)
  const file = join(directory, collaboration)
  await fs.mkdir(dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify(state))
  return { directory, file }
}

async function indexTranscript(index: string, file: string, id: string, message: string) {
  await fs.writeFile(file, message)
  const fingerprint = await captureSourceFingerprint({ path: file, indexedBytes: message.length, parserVersion: 13 })
  const encoded = serializeSourceFingerprint(fingerprint).replace(/^.*:v2:/, LEGACY_FINGERPRINT_PREFIXES.source)
  const db = new Database(index)
  try {
    db.run("INSERT INTO source_files (path, kind, size_bytes, mtime_ms, prefix_hash, parser_version, state, updated_at_ms) VALUES (?, 'transcript', ?, 1, ?, 13, 'ready', 1)", [file, message.length, encoded])
    db.run("INSERT INTO sessions (transcript_path, session_id, project_path, title, created_at, modified_at, modified_at_ms, message_count) VALUES (?, ?, ?, 'saved', '', '', 1, 1)", [file, id, basename(dirname(file))])
  } finally { db.close() }
}

async function indexedHistory(f: Awaited<ReturnType<typeof fixture>>) {
  const message = JSON.stringify({ sessionId: session, type: 'user', message: { role: 'user', content: 'Read @file.md' } }) + '\n'
  await fs.mkdir(dirname(join(f.shared, subagent)), { recursive: true })
  const file = join(f.shared, transcript)
  await fs.writeFile(join(f.shared, subagent), 'child transcript')
  await fs.writeFile(join(f.shared, other), 'not indexed')
  await indexTranscript(f.index, file, session, message)
  return { message, file }
}

test('0.7.7 desktop keeps its own account files and leaves the shared configuration untouched', async () => {
  const f = await fixture()
  const fake = { accessToken: 'fixture-access', refreshToken: 'fixture-refresh', expiresAt: 1723456789000, futureFlag: false }
  const accounts = {
    'openai-oauth.json': { ...fake, accountId: 'fixture-account' },
    'grok-oauth.json': { ...fake, email: null, clientId: null },
    'oauth.json': { ...fake, refreshToken: null, scopes: ['demo'], subscriptionType: null },
    'deepseek-oauth.json': { token: 'fixture', issuer: 'https://platform.deepseek.com', deviceId: session },
    'deepseek-device.json': { id: session },
  }
  for (const [name, value] of Object.entries(accounts)) {
    await fs.writeFile(join(f.directory, name), JSON.stringify(value), { mode: 0o600 })
  }
  const outside = join(f.shared, 'oauth.json')
  await fs.writeFile(outside, 'other client')
  const result = await migrateStartupStorage(f)
  expect(result.state, result.issues.join(' ')).toBe('validation-required')
  expect((await completeStorageMigration(f.binding, result.id!, hooks)).state).toBe('ready')
  for (const [name, value] of Object.entries(accounts)) {
    const file = join(f.binding.internalDir, name)
    expect(await fs.readFile(file, 'utf8')).toBe(JSON.stringify(value))
    if (process.platform !== 'win32') expect((await fs.stat(file)).mode & 0o777).toBe(0o600)
  }
  expect(await fs.readFile(outside, 'utf8')).toBe('other client')
})

const pushRegistration = {
  id: 'test-registration', owner: 'fixture', platform: 'android', hostId: 'offline',
  tokenHash: 'a'.repeat(64), encryptedToken: 'fixture', expiresAt: 2_000_000_000_000,
  preferences: { decisions: true, completed: false, errors: true },
  quietHours: { enabled: false, start: '22:00', end: '07:00' }, timeZone: 'UTC',
}

test('0.7.7 retains the original push store and key when one registration has invalid preferences', async () => {
  const f = await fixture()
  const invalid = { ...pushRegistration, id: 'other', preferences: { ...pushRegistration.preferences, errors: 'false' } }
  const contents = JSON.stringify({ version: 1, registrations: [pushRegistration, invalid] })
  const key = 'x'.repeat(32)
  const file = join(f.directory, 'mobile-push.json')
  await fs.writeFile(file, contents)
  await fs.writeFile(file + '.key', key)
  await expect(prepareStorageMigration(f)).rejects.toThrow('invalid 0.7.7 desktop data')
  expect((await executeStorageMigration(f)).state).toBe('blocked')
  expect(await fs.readFile(file, 'utf8')).toBe(contents)
  expect(await fs.readFile(file + '.key', 'utf8')).toBe(key)
  expect(await fs.exists(join(f.binding.internalDir, 'mobile-push.json'))).toBe(false)
  expect(await fs.exists(join(f.binding.internalDir, 'mobile-push.json.key'))).toBe(false)
})

test.each(['empty', 'registered'])('0.7.7 archive, pet position, team history and %s push store retain their original fields', async kind => {
  const f = await fixture()
  await indexedHistory(f)
  const archive = { schemaVersion: 1, sessions: { [session]: { archived: true, extension: true } } }
  const registrations = kind === 'registered' ? [pushRegistration] : []
  const files = new Map([
    ['session-archives.json', JSON.stringify(archive)],
    ['pet-window.json', JSON.stringify({ x: -530, y: 72, region: { x: 2, y: 1, width: 84, height: 110 } })],
    [workbench, JSON.stringify({ schemaVersion: 1, sessionId: session, teams: [], updatedAt: '2026-01-01' })],
    ['mobile-push.json', JSON.stringify({ version: 1, registrations, retained: true })],
    ['mobile-push.json.key', 'x'.repeat(32)],
    [join('diagnostics', 'cli-diagnostics.jsonl'), '{"event":"offline"}\n'],
  ])
  for (const [relative, bytes] of files) {
    const file = join(f.directory, relative)
    await fs.mkdir(dirname(file), { recursive: true })
    await fs.writeFile(file, bytes)
  }
  const result = await migrateStartupStorage(f)
  expect(result.state, result.issues.join(' ')).toBe('validation-required')
  expect((await completeStorageMigration(f.binding, result.id!, hooks)).state).toBe('ready')
  for (const [relative, bytes] of files) {
    const copy = await fs.readFile(join(f.binding.internalDir, relative), 'utf8')
    if (relative === 'session-archives.json') expect(JSON.parse(copy)).toEqual(archive)
    else expect(copy).toBe(bytes)
  }
})

test.each([
  ['session-archives.json', '{"schemaVersion":2,"sessions":{}}'],
  ['session-archives.json', '{"schemaVersion":1,"sessions":{"old":{"archived":0}}}'],
  ['voice-vocabulary.json', '{"version":1,"terms":[]}'],
  ['voice-vocabulary.json', JSON.stringify({ ...emptyVocabulary, version: 2 })],
  ['voice-vocabulary.json', JSON.stringify({ ...emptyVocabulary, schemaVersion: 1 })],
  ['voice-vocabulary.json', JSON.stringify({ ...emptyVocabulary, terms: [{ ...voiceTerm, source: 'other' }] })],
  ['voice-vocabulary.json', JSON.stringify({ ...emptyVocabulary, terms: [voiceTerm, { ...voiceTerm, term: 'echoflow' }] })],
  ['voice-vocabulary.json', JSON.stringify({ ...emptyVocabulary, terms: [{ ...voiceTerm, aliases: [1] }] })],
  ['voice-vocabulary.json', JSON.stringify({ ...emptyVocabulary, suggestions: [{ ...voiceSuggestion, count: 0 }] })],
  ['voice-vocabulary.json', JSON.stringify({ ...emptyVocabulary, suggestions: [{ ...voiceSuggestion, term: 'x'.repeat(41) }] })],
  ['voice-vocabulary.json', JSON.stringify({ ...emptyVocabulary, dismissed: [null] })],
  ['voice-vocabulary.json', JSON.stringify({ ...emptyVocabulary, history: { lastRunAt: voiceTime, addedCount: -1 } })],
  ['voice-vocabulary.json.corrupt-1', JSON.stringify(emptyVocabulary)],
  ['pet-window.json', '{"x":1,"y":2,"region":{"width":0}}'],
  ['pet-window.json', '{"x":0,"y":2,"schemaVersion":1}'],
  [workbench, '{"schemaVersion":1,"sessionId":"different","teams":[]}'],
  ['mobile-push.json', '{"version":2,"registrations":[]}'],
  ['mobile-push.json', '{"version":1,"registrations":[{}]}'],
  ['mobile-push.json.key', 'orphan'],
  ['openai-oauth.json', '{"accessToken":"unproven"}'],
  ['oauth.json', '{"accessToken":"fixture","scopes":[],"schemaVersion":2}'],
  ['deepseek-oauth.json', '{"issuer":"https://example.invalid","deviceId":"other","token":"fake"}'],
  ['deepseek-device.json', '{"id":"unfinished"}'],
  ['grok-oauth.json', '{"accessToken":"fixture","expiresAt":0}'],
])('0.7.7 keeps invalid or unrelated %s in place', async (relative, bytes) => {
  const f = await fixture()
  const file = join(f.directory, relative!)
  await fs.mkdir(dirname(file), { recursive: true })
  await fs.writeFile(file, bytes!)
  await expect(prepareStorageMigration(f)).rejects.toThrow()
  expect(await fs.readFile(file, 'utf8')).toBe(bytes!)
  expect(await fs.exists(f.binding.root)).toBe(false)
})

test.each(['legacy', 'renamed'])('0.7.7 reopens a stopped conversation with %s collaboration state', async kind => {
  const f = await fixture()
  const { message } = await indexedHistory(f)
  if (kind === 'renamed') {
    const { directory } = await sharedCollaboration(f.shared)
    await fs.mkdir(join(directory, 'agent-teams'))
    await fs.writeFile(join(directory, workbench), JSON.stringify({ schemaVersion: 1, sessionId: session, teams: [] }))
  } else {
    await fs.mkdir(join(f.directory, 'session-collaboration'))
    await fs.writeFile(join(f.directory, collaboration), JSON.stringify(stopped))
  }
  const sources = (await discoverHeadlessStorageSources(f.binding)).reverse()
  const result = await migrateStartupStorage({ ...f, sources })
  expect(result.state, result.issues.join(' ')).toBe('validation-required')
  const done = await completeStorageMigration(f.binding, result.id!, hooks)
  expect(done.state, done.issues.join(' ')).toBe('ready')
  expect(await fs.readFile(join(f.binding.internalDir, collaboration), 'utf8')).toBe(JSON.stringify(stopped))
  if (kind === 'renamed') expect(await fs.exists(join(f.binding.internalDir, workbench))).toBe(true)
  expect(await fs.readFile(join(f.binding.root, transcript), 'utf8')).toBe(message)
  expect(await fs.readFile(join(f.shared, transcript), 'utf8')).toBe(message)
  expect(await fs.readFile(join(f.shared, 'settings.json'), 'utf8')).toBe(settings)
  expect(await discoverHeadlessStorageSources(f.binding)).toEqual([])
  const writer = await acquireStorageWriter(f.binding)
  await writer.release()
})

test.each(['only state', 'future state', 'bad member', 'bad message', 'bad revision', 'wrong team', 'invalid index',
  'extra file', 'other parent', 'archived index', 'duplicate source', 'no host log', 'no search index'])(
  '0.7.7 refuses unproven collaboration data: %s', async kind => {
    const f = await fixture(kind === 'other parent' ? 'other' : '.claude')
    const state = {
      ...stopped,
      ...(kind === 'future state' ? { version: 2 } : {}),
      ...(kind === 'bad revision' ? { revision: -1 } : {}),
      ...(kind === 'bad member' ? { members: { wrong: stopped.members[session] } } : {}),
      ...(kind === 'bad message' ? { messages: [{ status: 'accepted' }] } : {}),
    }
    const { directory, file } = await sharedCollaboration(f.shared, state)
    if (kind === 'invalid index') await fs.writeFile(f.index, 'not an index')
    if (kind === 'no host log') await fs.unlink(join(f.directory, 'diagnostics', 'electron-host.log'))
    if (kind === 'no search index') await fs.unlink(f.search)
    if (kind === 'extra file') await fs.writeFile(join(directory, 'settings.json'), settings)
    if (kind === 'wrong team') {
      await fs.mkdir(join(directory, 'agent-teams'))
      await fs.writeFile(join(directory, workbench), JSON.stringify({ schemaVersion: 1, sessionId: 'different', teams: [] }))
    }
    const sibling = { ...f.sources[0]!, directory }
    const index = { ...f.sources[0]!, ...(kind === 'archived index' ? { archive: true as const } : {}) }
    const sources = kind === 'only state' ? [sibling] : [sibling, index]
    if (kind === 'duplicate source') sources.push({ ...sibling })
    await expect(prepareStorageMigration({ ...f, sources })).rejects.toThrow()
    expect((await executeStorageMigration({ ...f, sources })).state).toBe('blocked')
    expect(await fs.readFile(file, 'utf8')).toBe(JSON.stringify(state))
    expect(await fs.exists(join(f.binding.internalDir, collaboration))).toBe(false)
    expect(await fs.exists(f.index)).toBe(true)
  },
)

test('0.7.7 preserves conflicting collaboration states in both namespaces', async () => {
  const f = await fixture()
  const { file } = await sharedCollaboration(f.shared)
  const original = JSON.stringify({ ...stopped, revision: 2 })
  const legacy = join(f.directory, collaboration)
  await fs.mkdir(dirname(legacy))
  await fs.writeFile(legacy, original)
  const sources = await discoverHeadlessStorageSources(f.binding)
  const result = await migrateStartupStorage({ ...f, sources })
  expect(result.state).toBe('blocked')
  expect(result.issues.join(' ')).toContain('Conflicting storage entity')
  expect(await fs.readFile(file, 'utf8')).toBe(JSON.stringify(stopped))
  expect(await fs.readFile(legacy, 'utf8')).toBe(original)
  expect(await fs.exists(join(f.binding.internalDir, collaboration))).toBe(false)
})

test('0.7.7 indexed history is copied once with its children and leaves shared originals intact', async () => {
  const f = await fixture()
  const { message, file } = await indexedHistory(f)
  expect((await prepareStorageMigration(f)).files).toBe(5)
  expect(await fs.exists(f.binding.root)).toBe(false)
  const result = await executeStorageMigration(f)
  expect(result.state, result.issues.join('\n')).toBe('validation-required')
  const copy = join(f.binding.root, transcript)
  expect(await fs.readFile(copy, 'utf8')).toBe(message)
  const done = await completeStorageMigration(f.binding, result.id!, hooks)
  expect(done.state, done.issues.join('\n')).toBe('ready')
  expect(await fs.readFile(join(f.binding.root, subagent), 'utf8')).toBe('child transcript')
  expect(await fs.readFile(file, 'utf8')).toBe(message)
  expect(await fs.readFile(join(f.shared, subagent), 'utf8')).toBe('child transcript')
  expect(await fs.readFile(join(f.shared, other), 'utf8')).toBe('not indexed')
  expect(await fs.exists(join(f.binding.root, other))).toBe(false)
  expect(await fs.exists(join(f.binding.root, 'settings.json'))).toBe(false)
  await fs.unlink(copy)
  expect(await discoverHeadlessStorageSources(f.binding)).toEqual([])
  const writer = await acquireStorageWriter(f.binding)
  try { expect(await fs.exists(copy)).toBe(false) } finally { await writer.release() }
})

// v0.8.0 published the two databases and host log, but never put the
// shared projects tree in its v2 journal. Keep this fixture independent
// of the current source discovery and receipt writer.
async function published080(phase: 'publishing' | 'validating' | 'accepted' | 'completed', variant?: 'empty' | 'profile' | 'mixed' | 'duplicate') {
  const f = await fixture()
  const installerEnv = { HOME: home, USERPROFILE: home, XDG_DATA_HOME: join(home, 'data'), LOCALAPPDATA: join(home, 'Local'), APPDATA: join(home, 'Roaming') }
  f.binding = resolveStorageBinding({ env: installerEnv, homeDir: home })
  const history = await indexedHistory(f)
  if (variant === 'empty') {
    const db = new Database(f.index)
    try { db.exec('DELETE FROM sessions') } finally { db.close() }
  }
  if (variant === 'duplicate') {
    const file = join(f.shared, 'projects', 'other-project', session + '.jsonl')
    await fs.mkdir(dirname(file), { recursive: true })
    await indexTranscript(f.index, file, session, history.message.replace('Read', 'Edit'))
  }
  if (variant === 'mixed' || variant === 'duplicate') {
    const id = 'b17cd7ef-d217-4bae-8488-222222222222'
    await indexTranscript(f.index, join(f.shared, other), id, history.message.replace(session, id))
  }
  const { root, internalDir } = f.binding
  const id = randomUUID()
  const attempt = randomUUID()
  const transaction = join(internalDir, 'migrations', id)
  const backups = join(transaction, 'sources', '0')
  await fs.mkdir(backups, { recursive: true })
  await fs.writeFile(join(root, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
  const directories: object[] = []
  const published: object[] = []
  for (const relative of ['db', 'diagnostics']) {
    const source = join(f.directory, relative)
    const target = join(internalDir, relative)
    const mode = (await fs.stat(source)).mode
    await fs.mkdir(target)
    await fs.mkdir(join(transaction, 'staged', attempt, '0', 'echoflow-code', relative), { recursive: true })
    await fs.mkdir(join(backups, relative))
    directories.push({ relative, mode, identity: await migrationDirectoryIdentity(source) })
    published.push({ relative: join('echoflow-code', relative), source, mode, created: true, identity: await migrationDirectoryIdentity(target) })
  }
  const entries: object[] = []
  for (const relative of [join('db', 'index-v1.sqlite'), join('db', 'search-index-v1.sqlite'), join('diagnostics', 'electron-host.log')]) {
    const source = join(f.directory, relative)
    const destination = join('echoflow-code', relative)
    const original = await regularIdentity(source)
    await fs.copyFile(source, join(backups, relative))
    await fs.copyFile(source, join(root, destination))
    const receipt = await regularIdentity(join(root, destination))
    entries.push({ source: 0, relative, destination, original, baseline: null, stagedDigest: original.digest,
      publicationIntent: receipt, published: receipt, ...(phase === 'completed' ? { cleaned: true } : {}) })
  }
  const sources: object[] = [{ ...f.sources[0]!, identity: await migrationDirectoryIdentity(f.directory), directories }]
  if (variant === 'profile') {
    const profile = join(home, 'retired-profile')
    await fs.mkdir(dirname(join(profile, transcript)), { recursive: true })
    const snapshot = { directory: profile, markerRoot: profile, identity: await migrationDirectoryIdentity(profile), directories: [] }
    const source = join(profile, transcript)
    const backup = join(transaction, 'sources', '1', transcript)
    await fs.mkdir(dirname(backup), { recursive: true })
    await fs.copyFile(history.file, source)
    await fs.copyFile(source, backup)
    const original = await regularIdentity(source)
    const receipt = await regularIdentity(backup)
    entries.push({ source: 1, relative: transcript, destination: transcript, original, baseline: null, stagedDigest: original.digest,
      publicationIntent: receipt, published: receipt, cleaned: true })
    sources.push(snapshot)
    await fs.rm(profile, { recursive: true })
  }
  const relocations = join(internalDir, 'storage-relocations.json')
  await fs.writeFile(relocations, JSON.stringify({ version: 2, previousRoots: [], mappings: [{ from: f.directory, to: 'echoflow-code' }] }))
  const intent = await regularIdentity(relocations)
  const journal = join(transaction, 'journal.json')
  const state = { publishing: 'blocked', validating: 'validation-required', accepted: 'cleanup-pending', completed: 'ready' }[phase]
  await fs.writeFile(journal, JSON.stringify({
    version: 2, id, root, rootIdentity: await migrationDirectoryIdentity(root), transactionIdentity: await migrationDirectoryIdentity(transaction),
    globalConfigDestination: '.claude.json', attempt, phase, state, entries, directories: published, issues: [],
    sources,
    archiveFiles: [], relocation: { baseline: null, intent, published: intent },
  }))
  if (phase === 'completed') await fs.rm(f.directory, { recursive: true })
  const app = {
    getPath: (name: 'home' | 'exe' | 'userData') => name === 'home' ? home : name === 'exe' ? join(home, 'bin', 'app') : root,
    commandLine: { hasSwitch: () => false, getSwitchValue: () => '' },
  }
  const open = (validate = async () => {}, startupHooks: StorageMigrationHooks = hooks, selected = root) => {
    const launch = discoverDesktopStorage(app, {
      CLAUDE_CONFIG_DIR: selected, XDG_CONFIG_HOME: join(home, '.config'),
      ...(selected !== root ? { XDG_DATA_HOME: installerEnv.XDG_DATA_HOME } : {}),
    }, 'linux', home)
    return initializeDesktopStorage(launch, startupHooks, validate)
  }
  const start = async (...options: Parameters<typeof open>) => {
    const lease = await open(...options)
    await lease.release()
  }
  return { ...f, ...history, journal, open, start, installerEnv, backup: join(backups, 'db', 'index-v1.sqlite'), target: join(root, transcript) }
}

async function deletePublishedSession(root: string) {
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = root
  try {
    const { SessionService } = await import('../server/services/sessionService.js')
    await new SessionService().deleteSession(session)
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
}

test.each(['first writer', 'existing writer', 'busy'] as const)('0.8.0 deferred recovery respects explicit deletion: %s', async kind => {
  const f = await published080('completed', 'mixed')
  const original = await fs.readFile(f.journal)
  const backup = await regularIdentity(f.backup)
  const sibling = await fs.readFile(join(f.shared, other))
  const record = join(dirname(f.journal), 'deleted-sessions-v1.json')
  await fs.mkdir(dirname(f.target), { recursive: true })
  await fs.writeFile(f.target, f.message.replace('Read', 'Edit'))
  let busy = 0
  const unavailable = {
    ...hooks,
    assertQuiescent: async () => {
      busy++
      throw new Error('shared scope in use')
    },
  }
  const existing = kind === 'existing writer' ? await acquireStorageWriter(f.binding) : undefined
  try {
    const writer = kind === 'first writer' ? await acquireStorageWriter(f.binding)
      : await f.open(async () => { throw new Error('unexpected publication') }, unavailable)
    try {
      expect(busy).toBe(kind === 'busy' ? 1 : 0)
      expect((await readStorageMigrationStatus(f.binding))?.sessionIndexPending).toBe(true)
      await deletePublishedSession(f.binding.root)
      expect(await fs.exists(f.target)).toBe(false)
      expect(await fs.exists(join(f.binding.root, other))).toBe(false)
    } finally { await writer.release() }
  } finally { await existing?.release() }
  if (kind === 'busy') await f.start(undefined, unavailable)
  expect(JSON.parse(await fs.readFile(record, 'utf8'))).toEqual([createHash('sha256').update(session).digest('hex')])
  for (let boot = 0; boot < 2; boot++) {
    await f.start()
    expect(await fs.exists(f.target)).toBe(false)
    expect(await fs.exists(join(f.binding.root, subagent))).toBe(false)
    expect(await fs.readFile(join(f.binding.root, other))).toEqual(sibling)
    expect((await readStorageMigrationStatus(f.binding))?.sessionIndexPending).toBeUndefined()
  }
  expect(await fs.readFile(f.file, 'utf8')).toBe(f.message)
  expect(await fs.readFile(join(f.shared, subagent), 'utf8')).toBe('child transcript')
  expect(await fs.readFile(join(f.shared, other))).toEqual(sibling)
  expect(await fs.exists(record)).toBe(false)
  expect(await fs.readFile(f.journal)).toEqual(original)
  expect(await regularIdentity(f.backup)).toEqual(backup)
})

test('0.8.0 cannot commit deletion with an unsupported pending exclusion record', async () => {
  const f = await published080('completed')
  const record = join(dirname(f.journal), 'deleted-sessions-v1.json')
  const unknown = '{"version":42,"future":true}'
  await fs.writeFile(record, unknown)
  await fs.mkdir(dirname(f.target), { recursive: true })
  await fs.writeFile(f.target, f.message)
  const writer = await f.open()
  try {
    expect((await readStorageMigrationStatus(f.binding))?.sessionIndexPending).toBe(true)
    await expect(deletePublishedSession(f.binding.root)).rejects.toThrow('Invalid session deletion record')
    expect(await fs.readFile(f.target, 'utf8')).toBe(f.message)
    expect(await fs.readFile(record, 'utf8')).toBe(unknown)
  } finally { await writer.release() }
  await expect(f.start(undefined, hooks, join(home, 'selected'))).rejects.toThrow('Invalid session deletion record')
  expect(await fs.exists(join(f.binding.internalDir, 'storage-handoffs'))).toBe(false)
  expect(await fs.readFile(record, 'utf8')).toBe(unknown)
})

test('0.8.0 refused unlink leaves recovery eligible and settled writers need no deletion record', async () => {
  const f = await published080('completed')
  await fs.mkdir(dirname(f.target), { recursive: true })
  await fs.writeFile(f.target, f.message)
  const record = join(dirname(f.journal), 'deleted-sessions-v1.json')
  const writer = await acquireStorageWriter(f.binding)
  const files = await import('node:fs/promises')
  const unlink = files.unlink
  const refused = spyOn(files, 'unlink').mockImplementation(async file => {
    if (file === f.target) throw new Error('fixture busy')
    return unlink(file)
  })
  try {
    await expect(deletePublishedSession(f.binding.root)).rejects.toThrow('fixture busy')
    expect(await fs.readFile(f.target, 'utf8')).toBe(f.message)
    expect(await fs.exists(record)).toBe(false)
  } finally {
    refused.mockRestore()
    await writer.release()
  }
  await fs.unlink(f.target)
  const settled = await f.open()
  try {
    expect(await fs.readFile(f.target, 'utf8')).toBe(f.message)
    await deletePublishedSession(f.binding.root)
    expect(await fs.exists(f.target)).toBe(false)
    expect(await fs.exists(record)).toBe(false)
  } finally { await settled.release() }
})

test('0.8.0 pending deletion survives a profile move and two desktop starts', async () => {
  const f = await published080('completed', 'mixed')
  const root = join(home, 'selected')
  const original = await fs.readFile(f.journal)
  const sibling = await fs.readFile(join(f.shared, other))
  await fs.mkdir(dirname(f.target), { recursive: true })
  await fs.writeFile(f.target, f.message.replace('Read', 'Edit'))
  const writer = await acquireStorageWriter(f.binding)
  try {
    await deletePublishedSession(f.binding.root)
    expect(await fs.exists(f.target)).toBe(false)
  } finally { await writer.release() }
  const deletion = await fs.readFile(join(dirname(f.journal), 'deleted-sessions-v1.json'))
  for (let boot = 0; boot < 2; boot++) {
    await f.start(undefined, hooks, root)
    expect(await fs.readFile(join(root, other))).toEqual(sibling)
    expect(await fs.exists(join(root, transcript))).toBe(false)
    expect(await fs.exists(join(root, subagent))).toBe(false)
  }
  expect(await fs.exists(f.binding.root)).toBe(false)
  const scope = createHash('sha256').update(f.binding.root).update('\0echoflow-code').digest('hex')
  const archived = join(root, 'echoflow-code', 'migration-history', scope, 'migrations', JSON.parse(original.toString()).id)
  expect(await fs.readFile(join(archived, 'journal.json'))).toEqual(original)
  expect(await fs.readFile(join(archived, 'deleted-sessions-v1.json'))).toEqual(deletion)
  expect(await fs.readFile(f.file, 'utf8')).toBe(f.message)
  expect(await fs.readFile(join(f.shared, subagent), 'utf8')).toBe('child transcript')
  expect(await fs.readFile(join(f.shared, other))).toEqual(sibling)
}, 60_000)

test('0.8.0 pending deletion on an intermediate owner requires its signed copy on the next root', async () => {
  const f = await published080('completed', 'mixed')
  const move = async (directory: string, root: string) => {
    const binding = resolveStorageBinding({ env: {}, roots: [root] })
    const result = await executeStorageMigration({ binding, hooks, sources: [{ directory, markerRoot: directory }] })
    expect(result.state, result.issues.join(' ')).toBe('validation-required')
    expect((await completeStorageMigration(binding, result.id!, hooks)).state).toBe('ready')
    return { binding, owner: join(binding.internalDir, 'migrations', result.id!) }
  }
  const middle = await move(f.binding.root, join(home, 'middle'))
  const target = join(middle.binding.root, transcript)
  await fs.mkdir(dirname(target), { recursive: true })
  await fs.writeFile(target, f.message)
  const writer = await acquireStorageWriter(middle.binding)
  try { await deletePublishedSession(middle.binding.root) } finally { await writer.release() }
  const record = join(middle.owner, 'deleted-sessions-v1.json')
  const bytes = await fs.readFile(record)
  const root = join(home, 'selected')
  const last = await move(middle.binding.root, root)
  const receipt = JSON.parse(await fs.readFile(join(last.owner, 'journal.json'), 'utf8'))
  const entry = receipt.entries.find((item: { relative: string }) => join(middle.binding.root, item.relative) === record)
  const signed = join(root, entry.destination)
  await fs.rename(signed, join(home, 'held'))
  await expect(f.start(undefined, hooks, root)).rejects.toThrow(/ENOENT|missing/i)
  await fs.rename(join(home, 'held'), signed)
  await fs.writeFile(signed, '[]')
  await expect(f.start(undefined, hooks, root)).rejects.toThrow(/changed/i)
  expect(await fs.exists(join(root, transcript))).toBe(false)
  await fs.writeFile(signed, bytes)
  await f.start(undefined, hooks, root)
  expect(await fs.exists(join(root, transcript))).toBe(false)
  expect(await fs.readFile(join(root, other))).toEqual(await fs.readFile(join(f.shared, other)))
  expect(await fs.readFile(signed)).toEqual(bytes)
}, 60_000)

test('0.8.0 cross-root recovery binds the archived parent and its backups through acceptance', async () => {
  const f = await published080('completed')
  const root = join(home, 'selected')
  const target = join(root, transcript)
  const parent = await fs.readFile(f.journal)
  const backup = await fs.readFile(f.backup)
  const scope = createHash('sha256').update(f.binding.root).update('\0echoflow-code').digest('hex')
  const archived = join(root, 'echoflow-code', 'migration-history', scope, 'migrations', JSON.parse(parent.toString()).id)
  const index = join(archived, 'sources', '0', 'db', 'index-v1.sqlite')
  await expect(f.start(async () => {
    if (await fs.exists(target)) await fs.appendFile(index, 'changed during validation')
  }, hooks, root)).rejects.toThrow(/changed/i)
  const binding = resolveStorageBinding({ env: {}, roots: [root] })
  await expect(acquireStorageWriter(binding)).rejects.toThrow()
  const journal = join(archived, 'journal.json')
  expect(await fs.readFile(journal)).toEqual(parent)
  await fs.writeFile(index, backup)
  await f.start(undefined, hooks, root)
  expect(await fs.readFile(target, 'utf8')).toBe(f.message)
  expect(await fs.readFile(join(root, subagent), 'utf8')).toBe('child transcript')
  expect(await fs.exists(join(root, other))).toBe(false)
  expect(await fs.readFile(f.file, 'utf8')).toBe(f.message)
  expect(await fs.readFile(join(f.shared, subagent), 'utf8')).toBe('child transcript')
  await fs.appendFile(journal, ' ')
  await expect(acquireStorageWriter(binding)).rejects.toThrow(/changed/i)
  await fs.writeFile(journal, parent)
  await fs.unlink(target)
  await f.start(async () => { throw new Error('replayed deleted session') }, hooks, root)
  expect(await fs.exists(target)).toBe(false)
}, 60_000)

test('0.8.0 cross-root claims keep a deleted ID retired without losing unrelated sessions', async () => {
  const f = await published080('completed', 'mixed')
  const directory = join(home, 'retired')
  const root = join(home, '.config', PRODUCT_IDENTITY.legacyDesktopPackageNames[0]!)
  const binding = resolveStorageBinding({ env: {}, roots: [root] })
  const claimed = join('projects', 'another-project', session.toUpperCase() + '.jsonl')
  await fs.mkdir(dirname(join(directory, claimed)), { recursive: true })
  await fs.writeFile(join(directory, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
  await fs.writeFile(join(directory, claimed), f.message.replace('Read', 'Edit'))
  const result = await executeStorageMigration({ binding, hooks, sources: [{ directory, markerRoot: directory }] })
  expect(result.state).toBe('validation-required')
  expect((await completeStorageMigration(binding, result.id!, hooks)).state).toBe('ready')
  const writer = await acquireStorageWriter(binding)
  try { await fs.unlink(join(root, claimed)) } finally { await writer.release() }
  await f.start()
  await f.start()
  expect(await fs.exists(root)).toBe(false)
  expect(await fs.exists(f.target)).toBe(false)
  expect(await fs.exists(join(f.binding.root, subagent))).toBe(false)
  expect(await fs.readFile(join(f.binding.root, other))).toEqual(await fs.readFile(join(f.shared, other)))
  expect(await fs.readFile(f.file, 'utf8')).toBe(f.message)
}, 60_000)

test.each(['primary', 'both'])('0.8.0 cross-root missing backup stops before handoff and can be restored: %s', async kind => {
  const f = await published080('completed')
  const original = await fs.readFile(f.journal)
  const backup = await fs.readFile(f.backup)
  const search = join(dirname(f.backup), 'search-index-v1.sqlite')
  if (kind === 'both') await fs.rename(search, join(home, 'search-backup'))
  await fs.unlink(f.backup)
  const selected = join(home, 'selected')
  await expect(f.start(undefined, hooks, selected)).rejects.toThrow(/restore.*backup.*retry/i)
  expect(await fs.readFile(f.journal)).toEqual(original)
  expect(await fs.exists(join(f.binding.internalDir, 'storage-handoffs'))).toBe(false)
  expect(await fs.exists(f.target)).toBe(false)
  expect(await fs.readFile(f.file, 'utf8')).toBe(f.message)
  await fs.writeFile(f.backup, backup)
  if (kind === 'both') await fs.rename(join(home, 'search-backup'), search)
  await f.start(undefined, hooks, selected)
  expect(await fs.readFile(join(selected, transcript), 'utf8')).toBe(f.message)
}, 60_000)

test('0.8.0 cross-root recovery defers a busy shared directory after accepting the moved profile', async () => {
  const f = await published080('completed')
  const root = join(home, 'selected')
  const binding = resolveStorageBinding({ env: {}, roots: [root] })
  const directory = f.binding.root
  const move = await executeStorageMigration({ binding, hooks, sources: [{ directory, markerRoot: directory }] })
  expect(move.state).toBe('validation-required')
  expect((await completeStorageMigration(binding, move.id!, hooks)).state).toBe('ready')
  let busy = 0
  await f.start(undefined, { ...hooks, assertQuiescent: async roots => {
    if (roots.includes(f.shared)) {
      busy++
      throw new Error('shared directory in use')
    }
  } }, root)
  expect(busy).toBe(1)
  expect(await readStorageMigrationStatus(binding)).toMatchObject({ state: 'ready', sessionIndexPending: true })
  expect(await fs.exists(join(root, transcript))).toBe(false)
  const away = join(home, 'moved-shared')
  await fs.rename(f.shared, away)
  await f.start(async () => { throw new Error('unexpected publication') }, hooks, root)
  expect(await readStorageMigrationStatus(binding)).toMatchObject({ state: 'ready', sessionIndexPending: true })
  expect(await fs.exists(f.shared)).toBe(false)
  expect(await fs.exists(join(root, transcript))).toBe(false)
  expect(await fs.readFile(join(away, transcript), 'utf8')).toBe(f.message)
  // An absent shared directory must not mask a missing signed backup.
  const journal = join(binding.internalDir, 'migrations', move.id!, 'journal.json')
  const original = await fs.readFile(journal)
  const entry = JSON.parse(original.toString()).entries.find((item: { relative: string }) => join(directory, item.relative) === f.backup)
  const backup = join(root, entry.destination)
  await fs.rename(backup, join(home, 'saved-index'))
  await expect(f.start(undefined, hooks, root)).rejects.toMatchObject({ code: 'ENOENT', path: backup })
  await fs.rename(join(home, 'saved-index'), backup)
  expect(await fs.readFile(journal)).toEqual(original)
  await fs.rename(away, f.shared)
  await f.start(undefined, hooks, root)
  expect(await fs.readFile(join(root, transcript), 'utf8')).toBe(f.message)
  expect(await fs.readFile(f.file, 'utf8')).toBe(f.message)
  expect((await readStorageMigrationStatus(binding))?.sessionIndexPending).toBeUndefined()
}, 60_000)

test('0.8.0 cross-root foreign migration-history cannot supply a parent', async () => {
  const f = await published080('completed')
  const scope = createHash('sha256').update(f.binding.root).update('\0echoflow-code').digest('hex')
  const archive = join(f.binding.internalDir, 'migration-history', scope)
  await fs.mkdir(archive, { recursive: true })
  await fs.rename(join(f.binding.internalDir, 'migrations'), join(archive, 'migrations'))
  const selected = join(home, 'selected')
  await f.start(undefined, hooks, selected)
  expect(await fs.exists(join(selected, transcript))).toBe(false)
  expect(await fs.readFile(f.file, 'utf8')).toBe(f.message)
}, 60_000)

test('0.8.0 cross-root startup ignores unrelated damaged history after a normal profile move', async () => {
  const directory = join(home, 'old')
  await fs.mkdir(directory)
  await fs.writeFile(join(directory, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
  const previous = resolveStorageBinding({ env: {}, roots: [join(home, 'previous')] })
  const root = join(home, 'selected')
  const binding = resolveStorageBinding({ env: {}, roots: [root] })
  const first = await executeStorageMigration({ binding: previous, hooks, sources: [{ directory, markerRoot: directory }] })
  expect(first.state).toBe('validation-required')
  expect((await completeStorageMigration(previous, first.id!, hooks)).state).toBe('ready')
  const moved = await executeStorageMigration({ binding, hooks, sources: [{ directory: previous.root, markerRoot: previous.root }] })
  expect(moved.state).toBe('validation-required')
  expect((await completeStorageMigration(binding, moved.id!, hooks)).state).toBe('ready')
  const scope = createHash('sha256').update(previous.root).update('\0echoflow-code').digest('hex')
  const archived = join(binding.internalDir, 'migration-history', scope, 'migrations', first.id!, 'journal.json')
  await fs.appendFile(archived, 'damaged')
  expect((await readStorageMigrationStatus(binding))?.sessionIndexPending).toBeUndefined()
  const lease = await initializeDesktopStorage({ binding, sources: [], issues: [] }, hooks, async () => {
    throw new Error('unexpected session recovery')
  })
  await lease.release()
  expect(await fs.readFile(archived, 'utf8')).toEndWith('damaged')
}, 60_000)

test('0.8.0 cross-root recovery rejects a backup omitted from the active move receipt', async () => {
  const f = await published080('completed')
  const root = join(home, 'selected')
  const binding = resolveStorageBinding({ env: {}, roots: [root] })
  const directory = f.binding.root
  const move = await executeStorageMigration({ binding, hooks, sources: [{ directory, markerRoot: directory }] })
  expect(move.state).toBe('validation-required')
  expect((await completeStorageMigration(binding, move.id!, hooks)).state).toBe('ready')
  const journal = join(binding.internalDir, 'migrations', move.id!, 'journal.json')
  const original = await fs.readFile(journal)
  const receipt = JSON.parse(original.toString())
  const backup = receipt.entries.find((entry: { relative: string }) => join(directory, entry.relative) === f.backup)
  expect(await fs.exists(join(root, backup.destination))).toBe(true)
  receipt.entries.splice(receipt.entries.indexOf(backup), 1)
  await fs.writeFile(journal, JSON.stringify(receipt))
  await expect(f.start(undefined, hooks, root)).rejects.toThrow(/unverified moved storage file/i)
  expect(await fs.exists(join(root, transcript))).toBe(false)
  expect(await fs.readFile(f.file, 'utf8')).toBe(f.message)
  await fs.writeFile(journal, original)
  await f.start(undefined, hooks, root)
  expect(await fs.readFile(join(root, transcript), 'utf8')).toBe(f.message)
}, 60_000)

test('0.8.0 completed receipt admits the installer before optional desktop recovery', async () => {
  const { recoverInstallerStorage } = await import('../../desktop/sidecars/installerStorageRecovery')
  const f = await published080('completed')
  const before = await fs.readFile(f.journal)
  const request = { env: f.installerEnv, profile: f.binding.root, installDirs: [join(home, 'install')] }
  expect(await recoverInstallerStorage(request)).toEqual({ root: f.binding.root, state: 'ready' })
  expect(await readStorageMigrationStatus(f.binding)).toMatchObject({
    state: 'ready', id: JSON.parse(before.toString()).id, sources: [f.directory], files: 3, sessionIndexPending: true,
  })
  expect(await fs.readFile(f.journal)).toEqual(before)
  expect(await fs.exists(f.target)).toBe(false)
  await f.start()
  expect(await fs.readFile(f.target, 'utf8')).toBe(f.message)
})

test.each(['publishing', 'validating', 'accepted', 'completed'] as const)('0.8.0 %s index recovers shared history once on desktop startup', async phase => {
  const f = await published080(phase)
  const before = await fs.readFile(f.journal)
  const backup = await regularIdentity(f.backup)
  if (phase === 'completed') {
    // The active index may have been rebuilt since the original acceptance.
    const db = new Database(join(f.binding.internalDir, 'db', 'index-v1.sqlite'))
    try { db.exec('DELETE FROM sessions') } finally { db.close() }
  }
  await f.start()
  expect(await fs.exists(f.target)).toBe(true)
  expect(await fs.readFile(f.target, 'utf8')).toBe(f.message)
  expect(await fs.readFile(join(f.binding.root, subagent), 'utf8')).toBe('child transcript')
  expect(await fs.exists(join(f.binding.root, other))).toBe(false)
  expect(await fs.readFile(f.file, 'utf8')).toBe(f.message)
  expect(await fs.readFile(join(f.shared, subagent), 'utf8')).toBe('child transcript')
  expect(await regularIdentity(f.backup)).toEqual(backup)
  if (phase === 'completed') expect(await fs.readFile(f.journal)).toEqual(before)
  expect((await readStorageMigrationStatus(f.binding))?.state).toBe('ready')
  await fs.unlink(f.target)
  await f.start(async () => { throw new Error('accepted history was replayed') })
  expect(await fs.exists(f.target)).toBe(false)
})

test.each(['empty', 'profile'] as const)('0.8.0 %s has no unclaimed sessions and needs no shared writer exclusion', async kind => {
  const f = await published080('completed', kind)
  const original = await fs.readFile(f.journal)
  let checks = 0
  await f.start(async () => { throw new Error('unexpected import') }, { ...hooks, assertQuiescent: async () => {
    checks++
    throw new Error('another app has settings.json open')
  } })
  expect(checks).toBe(0)
  expect(await fs.exists(f.target)).toBe(false)
  expect(await fs.exists(join(f.binding.root, subagent))).toBe(false)
  expect(await fs.readFile(f.file, 'utf8')).toBe(f.message)
  expect(await fs.readFile(f.journal)).toEqual(original)
})

test.each(['moved', 'cleared', 'missing backup', 'changed backup', 'changed session', 'grown', 'conflict', 'busy', 'writer'])(
  '0.8.0 completed profile stays usable when session recovery is unsafe: %s', async kind => {
    const f = await published080('completed')
    const original = await fs.readFile(f.journal)
    const moved = join(home, 'moved')
    if (kind === 'moved') await fs.rename(f.shared, moved)
    if (kind === 'cleared') await fs.unlink(f.file)
    if (kind === 'missing backup') await fs.unlink(f.backup)
    if (kind === 'changed backup') await fs.appendFile(f.backup, 'changed')
    if (kind === 'changed session') await fs.writeFile(f.file, f.message.replace('Read', 'Edit'))
    if (kind === 'grown') await fs.appendFile(f.file, f.message)
    if (kind === 'conflict') {
      await fs.mkdir(dirname(f.target), { recursive: true })
      await fs.writeFile(f.target, 'newer conversation')
    }
    const writer = kind === 'writer' ? await acquireStorageWriter(f.binding) : undefined
    const busy = { ...hooks, assertQuiescent: async () => { throw new Error('another app is open') } }
    try {
      await f.start(async () => { throw new Error('unexpected publication') }, kind === 'busy' ? busy : hooks)
    } finally { await writer?.release() }
    expect(await fs.readFile(f.journal)).toEqual(original)
    expect(await fs.readFile(join(kind === 'moved' ? moved : f.shared, subagent), 'utf8')).toBe('child transcript')
    expect(await fs.exists(join(f.binding.root, subagent))).toBe(false)
    if (kind === 'conflict') expect(await fs.readFile(f.target, 'utf8')).toBe('newer conversation')
    else expect(await fs.exists(f.target)).toBe(false)
    expect((await readStorageMigrationStatus(f.binding))?.state).toBe('ready')
    if (kind === 'busy' || kind === 'writer') {
      await f.start()
      expect(await fs.readFile(f.target, 'utf8')).toBe(f.message)
    }
  },
)

test('0.8.0 selects the unchanged conversation independently of a changed sibling', async () => {
  const f = await published080('completed', 'mixed')
  await fs.appendFile(f.file, f.message)
  await f.start()
  expect(await fs.readFile(join(f.binding.root, other))).toEqual(await fs.readFile(join(f.shared, other)))
  expect(await fs.exists(f.target)).toBe(false)
  expect(await fs.exists(join(f.binding.root, subagent))).toBe(false)
  expect(await fs.readFile(f.file, 'utf8')).toBe(f.message + f.message)
})

test('0.8.0 skips both projects with the same indexed ID and recovers an independent session', async () => {
  const f = await published080('completed', 'duplicate')
  const duplicate = join('projects', 'other-project', session + '.jsonl')
  await f.start()
  expect(await fs.exists(f.target)).toBe(false)
  expect(await fs.exists(join(f.binding.root, duplicate))).toBe(false)
  expect(await fs.exists(join(f.binding.root, subagent))).toBe(false)
  expect(await fs.readFile(join(f.binding.root, other))).toEqual(await fs.readFile(join(f.shared, other)))
  expect(await fs.readFile(f.file, 'utf8')).toBe(f.message)
  expect(await fs.readFile(join(f.shared, duplicate), 'utf8')).toBe(f.message.replace('Read', 'Edit'))
  expect(await fs.readFile(join(f.shared, subagent), 'utf8')).toBe('child transcript')
})

test.each(['transcript', 'child directory'])('0.8.0 respects a same-ID %s in another project but ignores bare files', async kind => {
  const f = await published080('completed', 'mixed')
  const project = join(f.binding.root, 'projects', 'other-project')
  const local = kind === 'transcript' ? join(project, session + '.jsonl') : join(project, session.toUpperCase(), 'subagents', 'saved.jsonl')
  await fs.mkdir(dirname(local), { recursive: true })
  await fs.writeFile(local, 'local history')
  const bare = join(project, basename(other, '.jsonl'))
  await fs.writeFile(bare, 'ordinary file')
  await f.start()
  expect(await fs.exists(f.target)).toBe(false)
  expect(await fs.exists(join(dirname(f.target), session))).toBe(false)
  expect(await fs.readFile(local, 'utf8')).toBe('local history')
  expect(await fs.readFile(bare, 'utf8')).toBe('ordinary file')
  expect(await fs.readFile(join(f.binding.root, other))).toEqual(await fs.readFile(join(f.shared, other)))
  expect(await fs.readFile(f.file, 'utf8')).toBe(f.message)
  await fs.rename(project, join(home, 'saved-project-copy'))
  await f.start()
  expect(await fs.exists(f.target)).toBe(false)
})

test.each(['staging', 'validation', 'validation with a child directory'])(
  '0.8.0 blocks a competing project with the same ID during %s and resumes after it moves', async phase => {
    const f = await published080('completed')
    const parent = await fs.readFile(f.journal)
    const project = join(f.binding.root, 'projects', 'competing-project')
    const relative = phase === 'validation with a child directory' ? join(session, 'subagents', 'local.jsonl') : session + '.jsonl'
    const conflict = join(project, relative)
    const compete = async () => {
      await fs.mkdir(dirname(conflict), { recursive: true })
      await fs.writeFile(conflict, 'local history')
    }
    const staging = phase === 'staging'
    const start = staging ? f.start(undefined, { ...hooks, prepareResources: compete }) : f.start(compete)
    await expect(start).rejects.toThrow(/conflicting.*session/i)
    expect((await readStorageMigrationStatus(f.binding))?.state).toBe(staging ? 'blocked' : 'validation-required')
    await expect(acquireStorageWriter(f.binding)).rejects.toThrow()
    expect(await fs.exists(f.target)).toBe(!staging)
    expect(await fs.exists(join(f.binding.root, subagent))).toBe(!staging)
    expect(await fs.readFile(conflict, 'utf8')).toBe('local history')
    expect(await fs.readFile(f.file, 'utf8')).toBe(f.message)
    const copy = staging ? undefined : await regularIdentity(f.target)
    await fs.rename(project, join(home, 'saved-project-copy'))
    await f.start()
    if (copy) expect(await regularIdentity(f.target)).toEqual(copy)
    expect(await fs.readFile(f.target, 'utf8')).toBe(f.message)
    expect(await fs.readFile(join(f.binding.root, subagent), 'utf8')).toBe('child transcript')
    expect(await fs.readFile(f.journal)).toEqual(parent)
  },
)

test('0.8.0 interrupted session recovery keeps its own transaction and validates again', async () => {
  const f = await published080('completed')
  const original = await fs.readFile(f.journal)
  await expect(f.start(async () => { throw new Error('interrupted validation') })).rejects.toThrow('interrupted validation')
  const pending = await readStorageMigrationStatus(f.binding)
  expect(pending?.state).toBe('validation-required')
  await expect(acquireStorageWriter(f.binding)).rejects.toThrow('validation-required')
  const copy = await regularIdentity(f.target)
  await f.start()
  expect(await regularIdentity(f.target)).toEqual(copy)
  expect(await fs.readFile(f.journal)).toEqual(original)
  expect(await fs.readFile(f.file, 'utf8')).toBe(f.message)
})

test.each(['source', 'target', 'index'])('0.8.0 active recovery blocks a changed %s before acceptance', async kind => {
  const f = await published080('completed')
  const original = await fs.readFile(f.journal)
  const changed = kind === 'source' ? f.file : kind === 'target' ? f.target : f.backup
  await expect(f.start(async () => { await fs.appendFile(changed, 'later bytes') })).rejects.toThrow(/changed/i)
  await expect(acquireStorageWriter(f.binding)).rejects.toThrow()
  expect(await fs.readFile(f.journal)).toEqual(original)
  expect((await fs.readFile(changed)).subarray(-11).toString()).toBe('later bytes')
})

test.each(['rewrite', 'link', 'conflict'])('0.7.7 indexed history preserves both sides on %s', async kind => {
  const f = await fixture()
  const { file, message } = await indexedHistory(f)
  const target = join(f.binding.root, transcript)
  if (kind === 'rewrite') await fs.writeFile(file, message.replace('Read', 'Edit'))
  if (kind === 'link') await fs.link(file, join(home, 'alias'))
  if (kind === 'conflict') {
    await fs.mkdir(dirname(target), { recursive: true })
    await fs.writeFile(join(f.binding.root, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
    await fs.writeFile(target, 'existing conversation')
  }
  const result = await executeStorageMigration(f)
  expect(result.state).toBe('blocked')
  expect(await fs.readFile(file, 'utf8')).toBe(kind === 'rewrite' ? message.replace('Read', 'Edit') : message)
  expect(await fs.exists(f.index)).toBe(true)
  if (kind === 'conflict') expect(await fs.readFile(target, 'utf8')).toBe('existing conversation')
  else expect(await fs.exists(target)).toBe(false)
})

test('0.7.7 discovers a new subagent before publishing the first staged file', async () => {
  const f = await fixture()
  const { file, message } = await indexedHistory(f)
  const late = join(dirname(join(f.shared, subagent)), 'agent-late.jsonl')
  const result = await executeStorageMigration({
    ...f, hooks: { ...hooks, prepareResources: async () => { await fs.writeFile(late, 'another turn') } },
  })
  expect(result.state).toBe('blocked')
  expect(result.issues.join(' ')).toMatch(/indexed session/i)
  expect(await fs.exists(join(f.binding.root, transcript))).toBe(false)
  expect(await fs.exists(join(f.binding.internalDir, 'db', 'index-v1.sqlite'))).toBe(false)
  expect(await fs.readFile(file, 'utf8')).toBe(message)
  expect(await fs.readFile(late, 'utf8')).toBe('another turn')
})

test.each(['rewrite', 'new subagent', 'replaced subagent'])('0.7.7 history changed before acceptance: %s', async kind => {
  const f = await fixture()
  const { file, message } = await indexedHistory(f)
  const staging = await executeStorageMigration(f)
  expect(staging.state).toBe('validation-required')
  const child = join(f.shared, subagent)
  const result = await completeStorageMigration(f.binding, staging.id!, hooks, async () => {
    if (kind === 'rewrite') await fs.writeFile(file, message.replace('Read', 'Edit'))
    if (kind === 'new subagent') await fs.writeFile(join(dirname(child), 'agent-new.jsonl'), 'new data')
    if (kind === 'replaced subagent') {
      await fs.rename(child, join(home, 'saved-child'))
      await fs.writeFile(child, 'child transcript')
    }
  })
  expect(result.state).toBe('blocked')
  expect(result.issues.join(' ')).toMatch(/indexed session/i)
  expect(await fs.exists(f.index)).toBe(true)
  expect(await fs.readFile(join(f.binding.root, transcript), 'utf8')).toBe(message)
  expect(await fs.readFile(file, 'utf8')).toBe(kind === 'rewrite' ? message.replace('Read', 'Edit') : message)
  expect(await fs.readFile(join(f.shared, other), 'utf8')).toBe('not indexed')
})

async function checkpointedPair(file: string) {
  const db = new Database(file)
  let wal: Buffer
  let shm: Buffer
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_checkpoint(TRUNCATE)')
    wal = await fs.readFile(file + '-wal')
    shm = await fs.readFile(file + '-shm')
  } finally { db.close() }
  expect(wal.length).toBe(0)
  expect(shm.length).toBe(32768)
  await fs.writeFile(file + '-wal', wal)
  await fs.writeFile(file + '-shm', shm)
}

// Restore the bytes from just before close to simulate a killed 0.7.7 sidecar.
async function interruptedHistory(f: Awaited<ReturnType<typeof fixture>>) {
  const held = new Database(f.index)
  const files = [f.index, f.index + '-wal', f.index + '-shm']
  let originals: NonSharedBuffer[]
  try {
    held.exec('PRAGMA journal_mode=WAL; PRAGMA wal_checkpoint(TRUNCATE)')
    await indexedHistory(f)
    originals = await Promise.all(files.map(file => fs.readFile(file)))
  } finally { held.close() }
  expect(originals[1]!.length).toBeGreaterThan(32)
  await Promise.all(files.map((file, i) => fs.writeFile(file, originals[i]!)))
  return { files, originals }
}

test.each(['valid', 'damaged frame', 'stale header', 'incomplete frame'])('interrupted 0.7.7 session index with %s WAL', async kind => {
  const f = await fixture()
  const { files, originals } = await interruptedHistory(f)
  const wal = originals[1]!
  if (kind === 'damaged frame') wal[wal.length - 1] = wal[wal.length - 1]! ^ 1
  if (kind === 'stale header') originals[2]!.fill(0, 16, 40)
  if (kind === 'incomplete frame') originals[1] = wal.subarray(0, -1)
  if (kind !== 'valid') {
    await Promise.all(files.map((file, i) => fs.writeFile(file, originals[i]!)))
    await expect(prepareStorageMigration(f)).rejects.toThrow(/SQLite|WAL/)
    expect(await fs.exists(f.binding.root)).toBe(false)
  } else {
    expect((await prepareStorageMigration(f)).files).toBe(7)
    const result = await migrateStartupStorage(f)
    expect(result.state, result.issues.join(' ')).toBe('validation-required')
    expect(await fs.readFile(join(f.binding.root, transcript))).toEqual(await fs.readFile(join(f.shared, transcript)))
  }
  for (const [i, file] of files.entries()) {
    expect(await fs.readFile(file)).toEqual(originals[i]!)
  }
})

async function selectedDesktop() {
  const f = await fixture('My Projects 工作区')
  const binding = resolveStorageBinding({ env: { CLAUDE_CONFIG_DIR: f.shared } })
  const previous = { owner: PRODUCT_IDENTITY.storageName, appId: 'com.echoflow.code.desktop', schemaVersion: 1, extra: '旧标记' }
  const marker = join(binding.root, 'app.json')
  await fs.writeFile(marker, JSON.stringify(previous))
  await fs.writeFile(join(binding.root, 'desktop-server-state.json'), '{"lastPort":46827}')
  return { ...f, binding, marker, previous }
}

const windows: StorageMigrationHooks = {
  platform: 'win32',
  assertQuiescent: async () => { throw new Error('generic Windows migration unavailable') },
  validateSQLite: validateStorageSQLite,
  lockWindowsSnapshot: async () => ({ check: async () => {}, release: async () => {} }),
  permissions: { preflight: async () => {}, preserve: async () => {}, restrictStaging: async () => {} },
}

test('Windows 0.7.7 keeps a custom snapshot independent of unrelated shared window state', async () => {
  const f = await selectedDesktop()
  const shared = join(home, '.claude')
  await fs.mkdir(shared)
  const state = join(shared, 'window-state.json')
  await fs.writeFile(state, 'unrelated state')
  const input = { ...f, hooks: windows }
  expect((await migrateStartupStorage(input)).state).toBe('ready')
  await fs.writeFile(state, 'new unrelated state')
  expect((await migrateStartupStorage(input)).state).toBe('ready')
  expect(await fs.readFile(state, 'utf8')).toBe('new unrelated state')
  expect(await fs.exists(join(f.shared, 'window-state.json'))).toBe(false)
})

test.each(['pending', 'accepted'])('Windows 0.7.7 custom %s snapshot cannot fall back to retiring the source', async phase => {
  const f = await selectedDesktop()
  const source = join(f.directory, 'desktop-ui.json')
  const original = JSON.stringify(desktopPreferences)
  await fs.writeFile(source, original)
  if (phase === 'pending') {
    const lockWindowsSnapshot = async () => ({
      check: async (files?: readonly string[]) => {
        if (files?.length) throw new Error('interrupted')
      },
      release: async () => {},
    })
    await expect(migrateStartupStorage({ ...f, hooks: { ...windows, lockWindowsSnapshot } })).rejects.toThrow('interrupted')
  } else {
    expect((await migrateStartupStorage({ ...f, hooks: windows })).state).toBe('ready')
  }
  const receipt = join(f.binding.internalDir, 'migration-history', 'windows-split-v1', phase + '.json')
  const before = await fs.readFile(receipt)
  const result = await executeStorageMigration({ ...f, hooks: { ...windows, assertQuiescent: async () => {} } })
  expect(result.state).toBe('blocked')
  expect(result.issues.join(' ')).toContain('Windows legacy storage changed after snapshot')
  expect(await fs.readFile(receipt)).toEqual(before)
  expect(await fs.readFile(source, 'utf8')).toBe(original)
  expect(await fs.exists(f.index)).toBe(true)
  expect((await migrateStartupStorage({ ...f, hooks: windows })).state).toBe('ready')
})

test('Windows 0.7.7 with only indexes has no Local publications to lock', async () => {
  const f = await selectedDesktop()
  const result = await migrateStartupStorage({ ...f, hooks: { ...windows,
    lockWindowsSnapshot: async () => ({
      check: async files => {
        if (files && !files.length) throw new Error('No snapshot entries')
      },
      release: async () => {},
    }),
  } })
  expect(result.state).toBe('ready')
  expect(JSON.parse(await fs.readFile(f.marker, 'utf8'))).toMatchObject(buildEchoFlowOwnershipMarker())
})

test('Windows 0.7.7 replays interrupted WAL and preserves both history and archive on relaunch', async () => {
  const oldLocal = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = join(home, 'Local')
  try {
    const f = await fixture()
    const binding = resolveStorageBinding({ env: {}, roots: [join(home, 'Local', PRODUCT_IDENTITY.storageName)] })
    await fs.mkdir(binding.root, { recursive: true })
    await fs.writeFile(join(binding.root, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
    const { files, originals } = await interruptedHistory(f)
    const archive = JSON.stringify({ schemaVersion: 1, sessions: { [session]: { archived: true } } })
    await fs.writeFile(join(f.directory, 'session-archives.json'), archive)
    const input = { ...f, binding, hooks: windows }
    expect((await migrateStartupStorage(input)).state).toBe('ready')
    expect(await fs.readFile(join(binding.internalDir, 'session-archives.json'), 'utf8')).toBe(archive)
    expect(await fs.readFile(join(binding.root, transcript))).toEqual(await fs.readFile(join(f.shared, transcript)))
    expect((await migrateStartupStorage(input)).state).toBe('ready')
    for (const [i, file] of files.entries()) expect(await fs.readFile(file)).toEqual(originals[i]!)
  } finally {
    if (oldLocal === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = oldLocal
  }
})

async function publishedWindowsDesktop() {
  const f = await fixture()
  const binding = resolveStorageBinding({ env: { LOCALAPPDATA: join(home, 'Local') }, roots: [join(home, 'Local', PRODUCT_IDENTITY.storageName)] })
  await fs.mkdir(binding.root, { recursive: true })
  await fs.writeFile(join(binding.root, 'app.json'), JSON.stringify({ owner: PRODUCT_IDENTITY.storageName, appId: 'com.echoflow.code.desktop', schemaVersion: 1 }))
  await fs.writeFile(join(f.directory, 'desktop-ui.json'), JSON.stringify(desktopPreferences))
  await fs.writeFile(join(f.directory, 'public-access-devices.json'), '{"version":1,"devices":[]}')
  await fs.writeFile(join(f.shared, 'window-state.json'), '{"x":10,"y":10,"width":1024,"height":768,"maximized":false}')
  const sources = await discoverHeadlessStorageSources(binding)
  const { message, file } = await indexedHistory(f)
  return { ...f, binding, sources, hooks: windows, message, file }
}

test.each(['valid', 'changed', 'unrelated'])('Windows locks the 0.7.7 collaboration state with its index: %s', async kind => {
  const oldLocal = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = join(home, 'Local')
  try {
    const f = await publishedWindowsDesktop()
    const { directory, file } = await sharedCollaboration(f.shared)
    if (kind === 'unrelated') await fs.writeFile(join(directory, 'other.json'), '{}')
    const sources = (await discoverHeadlessStorageSources(f.binding)).reverse()
    const locked = new Set<string>()
    const input = { ...f, sources, hooks: { ...windows,
      lockWindowsSnapshot: async (files: readonly string[]) => {
        files.forEach(path => locked.add(path))
        if (kind === 'changed') await fs.appendFile(file, '\n')
        return { check: async () => {}, release: async () => {} }
      },
    } }
    const target = join(f.binding.internalDir, collaboration)
    if (kind === 'valid') {
      expect((await migrateStartupStorage(input)).state).toBe('ready')
      expect(locked.has(file)).toBe(true)
      expect(locked.has(f.index)).toBe(true)
      expect(await fs.readFile(target, 'utf8')).toBe(JSON.stringify(stopped))
      expect(await fs.readFile(join(f.binding.root, transcript), 'utf8')).toBe(f.message)
      await fs.writeFile(target, JSON.stringify({ ...stopped, revision: 2 }))
      expect((await migrateStartupStorage(input)).state).toBe('ready')
      expect(JSON.parse(await fs.readFile(target, 'utf8')).revision).toBe(2)
    } else {
      await expect(migrateStartupStorage(input)).rejects.toThrow()
      expect(await fs.exists(target)).toBe(false)
      expect(await fs.exists(join(f.binding.root, transcript))).toBe(false)
    }
    expect(await fs.readFile(file, 'utf8')).toBe(JSON.stringify(stopped) + (kind === 'changed' ? '\n' : ''))
    expect(await fs.exists(f.index)).toBe(true)
  } finally {
    if (oldLocal === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = oldLocal
  }
})

test.each(['Local', 'custom'])('Windows snapshots one published 0.7.7 namespace from %s and preserves later edits', async kind => {
  const oldLocal = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = join(home, 'Local')
  try {
    const f = kind === 'Local' ? await publishedWindowsDesktop() : await selectedDesktop()
    const raw = JSON.stringify(desktopPreferences)
    await fs.writeFile(join(f.directory, 'desktop-ui.json'), raw)
    const frozen = new Set<string>()
    const input = { ...f, hooks: { ...windows, lockWindowsSnapshot: async (files: readonly string[]) => {
      files.forEach(file => frozen.add(file))
      return { check: async () => {}, release: async () => {} }
    } } }
    expect((await migrateStartupStorage(input)).state).toBe('ready')
    expect(frozen.has(f.index)).toBe(true)
    const ui = join(f.binding.internalDir, 'desktop-ui.json')
    expect(await fs.readFile(ui, 'utf8')).toBe(raw)
    expect(await fs.readFile(join(f.directory, 'desktop-ui.json'), 'utf8')).toBe(raw)
    if ('message' in f) {
      expect(frozen.has(f.file)).toBe(true)
      expect(await fs.readFile(f.file, 'utf8')).toBe(f.message)
      expect(await fs.readFile(join(f.binding.root, transcript), 'utf8')).toBe(f.message)
      expect(await fs.readFile(join(f.binding.root, subagent), 'utf8')).toBe('child transcript')
      expect(await fs.exists(join(f.binding.root, other))).toBe(false)
      expect(await fs.exists(join(f.binding.internalDir, 'public-access-devices.json'))).toBe(true)
      expect(await fs.exists(join(f.binding.root, 'window-state.json'))).toBe(true)
      await fs.unlink(join(f.binding.root, transcript))
    }
    await fs.writeFile(ui, 'newer local edits')
    const writer = await acquireStorageWriter(f.binding)
    await writer.release()
    expect((await migrateStartupStorage(input)).state).toBe('ready')
    expect(await fs.readFile(ui, 'utf8')).toBe('newer local edits')
    expect(await fs.exists(join(f.binding.root, transcript))).toBe(false)
    expect(await fs.exists(f.index)).toBe(true)
  } finally {
    if (oldLocal === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = oldLocal
  }
})

test.each(['busy', 'changed', 'future', 'conflict', 'interrupted'])('Windows single published snapshot handles %s without losing originals', async kind => {
  const oldLocal = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = join(home, 'Local')
  try {
    const f = await publishedWindowsDesktop()
    const original = join(f.directory, 'desktop-ui.json')
    const target = join(f.binding.internalDir, 'desktop-ui.json')
    if (kind === 'future') await fs.writeFile(original, JSON.stringify({ ...desktopPreferences, schemaVersion: 8 }))
    if (kind === 'conflict') {
      await fs.mkdir(f.binding.internalDir)
      await fs.writeFile(target, 'local edits')
    }
    const locked = async () => {
      if (kind === 'busy') throw new Error('busy')
      if (kind === 'changed') await fs.appendFile(original, ' ')
      return {
        release: async () => {},
        check: async (published?: readonly string[]) => {
          if (kind === 'interrupted' && published?.length) throw new Error('interrupted')
        },
      }
    }
    await expect(migrateStartupStorage({ ...f, hooks: { ...windows, lockWindowsSnapshot: locked } })).rejects.toThrow()
    expect(await fs.readFile(f.file, 'utf8')).toBe(f.message)
    expect(await fs.exists(f.index)).toBe(true)
    if (kind === 'interrupted') {
      await expect(acquireStorageWriter(f.binding)).rejects.toThrow('pending')
      expect((await migrateStartupStorage(f)).state).toBe('ready')
      expect(await fs.readFile(target, 'utf8')).toBe(await fs.readFile(original, 'utf8'))
    } else if (kind === 'conflict') expect(await fs.readFile(target, 'utf8')).toBe('local edits')
    else expect(await fs.exists(target)).toBe(false)
  } finally {
    if (oldLocal === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = oldLocal
  }
})

test.each(['custom', 'custom with split Chromium'])('0.7.7 selected desktop upgrades in place and restarts: %s', async kind => {
  if (kind !== 'custom' && process.platform !== 'linux') return
  const f = await selectedDesktop()
  const original = await fs.readFile(f.marker)
  const data = await fs.readFile(f.index)
  const oldConfig = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = join(home, 'config')
  try {
    if (kind !== 'custom') {
      const profile = join(process.env.XDG_CONFIG_HOME, PRODUCT_IDENTITY.storageName)
      await fs.mkdir(profile, { recursive: true })
      await fs.writeFile(join(profile, 'Preferences'), '{"setting":77}')
      await expect(prepareStorageMigration({ binding: f.binding, sources: await discoverHeadlessStorageSources(f.binding) })).rejects.toThrow('ownership')
      for (const name of [LEGACY_SESSION_PARTITIONS.workspaceBrowser.slice(8), 'echoflow-site-login', 'echoflow-dedicated-login']) {
        await fs.mkdir(join(profile, 'Partitions', name), { recursive: true })
      }
    }
    const sources = await discoverHeadlessStorageSources(f.binding)
    expect(sources).toHaveLength(kind === 'custom' ? 1 : 2)
    const input = { binding: f.binding, sources, hooks }
    expect((await prepareStorageMigration(input)).files).toBe(kind === 'custom' ? 3 : 4)
    expect(await fs.readFile(f.marker)).toEqual(original)
    const result = await executeStorageMigration(input)
    expect(result.state, result.issues.join('\n')).toBe('validation-required')
    const completed = await completeStorageMigration(f.binding, result.id!, hooks, async () => {
      expect(await fs.readFile(f.marker)).toEqual(original)
    })
    expect(completed.state, completed.issues.join('\n')).toBe('ready')
    expect(JSON.parse(await fs.readFile(f.marker, 'utf8'))).toEqual({ ...buildEchoFlowOwnershipMarker(), extra: f.previous.extra })
    expect(await fs.readFile(join(f.binding.internalDir, 'db/index-v1.sqlite'))).toEqual(data)
    if (kind !== 'custom') expect(await fs.readFile(join(f.binding.root, 'Preferences'), 'utf8')).toBe('{"setting":77}')
    expect(await discoverHeadlessStorageSources(f.binding)).toEqual([])
    const writer = await acquireStorageWriter(f.binding)
    await writer.release()
    expect(await fs.readFile(join(f.binding.root, 'settings.json'), 'utf8')).toBe(settings)
  } finally {
    if (oldConfig === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = oldConfig
  }
})

test.each(['unselected', 'shared', 'future marker', 'no log', 'bad port', 'foreign database', 'linked host', 'no search index'])(
  '0.7.7 selected desktop rejects %s and leaves its old marker alone',
  async kind => {
    const f = await selectedDesktop()
    const host = join(f.binding.root, 'desktop-server-state.json')
    if (kind === 'unselected') f.binding = { ...f.binding, selection: 'default' }
    if (kind === 'shared') {
      const root = join(home, '.claude')
      await fs.rename(f.binding.root, root)
      f.binding = resolveStorageBinding({ env: { CLAUDE_CONFIG_DIR: root } })
      f.sources = [{ ...f.sources[0]!, markerRoot: root, directory: join(root, LEGACY_INTERNAL_DIRNAMES[0]) }]
      f.marker = join(root, 'app.json')
    }
    if (kind === 'future marker') await fs.writeFile(f.marker, JSON.stringify({ ...f.previous, schemaVersion: 2 }))
    if (kind === 'no log') await fs.unlink(join(f.directory, 'diagnostics/electron-host.log'))
    if (kind === 'bad port') await fs.writeFile(host, '{"lastPort":70000}')
    if (kind === 'foreign database') {
      const db = new Database(f.index)
      try { db.exec('DROP TABLE sessions') } finally { db.close() }
    }
    if (kind === 'linked host') await fs.link(host, join(home, 'other'))
    if (kind === 'no search index') await fs.unlink(f.search)
    const original = await fs.readFile(f.marker)
    await expect(prepareStorageMigration(f)).rejects.toThrow()
    expect(await fs.readFile(f.marker)).toEqual(original)
    expect(await fs.exists(f.binding.internalDir)).toBe(false)
  },
)

const corruptIndexBackup = '2026-07-15T02-03-04-005Z-sqlite_corrupt-39412c84'

test.each(['wal', 'shm'])('Windows 0.7.7 retains an isolated %s in a local index backup', async suffix => {
  const f = await selectedDesktop()
  const relative = join('db', 'backups', corruptIndexBackup, `index-v1.sqlite-${suffix}`)
  const source = join(f.directory, relative)
  const bytes = Buffer.from([0, 255, 1])
  await fs.mkdir(dirname(source), { recursive: true })
  await fs.writeFile(source, bytes)
  const input = { ...f, hooks: windows }
  expect((await migrateStartupStorage(input)).state).toBe('ready')
  const history = join(f.binding.internalDir, 'migration-history', 'windows-split-v1', 'sources')
  expect(await fs.readFile(join(history, LEGACY_INTERNAL_DIRNAMES[0], relative))).toEqual(bytes)
  expect(await fs.readFile(source)).toEqual(bytes)
  expect(await fs.exists(join(f.binding.internalDir, relative))).toBe(false)
  expect((await migrateStartupStorage(input)).state).toBe('ready')
})

test.each([
  'trace-index-v1.sqlite-wal',
  'scheduled-runs-v1.sqlite-shm',
  'backups/foreign/index-v1.sqlite-wal',
  `backups/${corruptIndexBackup}/index-v1.sqlite-journal`,
])('Windows 0.7.7 rejects an unpaired SQLite sidecar at %s', async name => {
  const f = await selectedDesktop()
  const file = join(f.directory, 'db', name)
  await fs.mkdir(dirname(file), { recursive: true })
  await fs.writeFile(file, 'original')
  await expect(migrateStartupStorage({ ...f, hooks: windows })).rejects.toThrow('Incomplete Windows SQLite snapshot')
  expect(await fs.readFile(file, 'utf8')).toBe('original')
})

test('0.7.7 preserves local index backups as opaque files after recovery and manual rebuild', async () => {
  const f = await fixture()
  const root = join(f.directory, 'db', 'backups')
  const files = [
    [join(corruptIndexBackup, 'index-v1.sqlite'), Buffer.from('SQLite format 3\0\xff', 'latin1')],
    [join(corruptIndexBackup, 'index-v1.sqlite-wal'), Buffer.from([1, 2])],
    [join(corruptIndexBackup, 'index-v1.sqlite-shm'), Buffer.from([3, 4])],
    [join('2026-07-15T02-03-04-006Z-manual_rebuild-ac6f0e67', 'index-v1.sqlite-wal'), Buffer.from([5])],
  ] as const
  for (const [name, bytes] of files) {
    const file = join(root, name)
    await fs.mkdir(dirname(file), { recursive: true })
    await fs.writeFile(file, bytes)
    await fs.chmod(file, 0o640)
  }
  const result = await migrateStartupStorage(f)
  expect(result.state, result.issues.join()).toBe('validation-required')
  expect((await completeStorageMigration(f.binding, result.id!, hooks)).state).toBe('ready')
  for (const [name, bytes] of files) {
    const target = join(f.binding.internalDir, 'db', 'backups', name)
    expect(await fs.readFile(target)).toEqual(bytes)
    if (process.platform !== 'win32') expect((await fs.stat(target)).mode & 0o777).toBe(0o640)
  }
})

test('0.7.7 accepts the empty local index backup root left by a rebuild with no files', async () => {
  const f = await fixture()
  await fs.mkdir(join(f.directory, 'db', 'backups'))
  expect((await prepareStorageMigration(f)).files).toBe(3)
})

test.each([
  'foreign/index-v1.sqlite',
  '.pending-2026-07-15T02-03-04-005Z-39412c84/index-v1.sqlite',
  '2026-02-30T02-03-04-005Z-sqlite_corrupt-39412c84/index-v1.sqlite',
  '2026-07-15T02-03-04-005Z-other-39412c84/index-v1.sqlite',
  '2026-07-15T02-03-04-005Z-sqlite_corrupt-39412c8g/index-v1.sqlite',
  `${corruptIndexBackup}/search-index-v1.sqlite`,
  `${corruptIndexBackup}/index-v1.sqlite-journal`,
  `${corruptIndexBackup}/nested/index-v1.sqlite`,
])('0.7.7 rejects unexpected local index backup paths: %s', async name => {
  const f = await fixture()
  const file = join(f.directory, 'db', 'backups', name)
  await fs.mkdir(dirname(file), { recursive: true })
  await fs.writeFile(file, 'foreign')
  await expect(prepareStorageMigration(f)).rejects.toThrow('unexpected 0.7.7 layout')
  expect(await fs.readFile(file, 'utf8')).toBe('foreign')
  expect(await fs.exists(f.binding.root)).toBe(false)
})

test('0.7.7 rejects a linked local index backup directory', async () => {
  const f = await fixture()
  const root = join(f.directory, 'db', 'backups')
  await fs.mkdir(root)
  await fs.symlink(join(f.directory, 'diagnostics'), join(root, corruptIndexBackup), 'junction')
  await expect(prepareStorageMigration(f)).rejects.toThrow('Linked product data')
  expect(await fs.exists(f.binding.root)).toBe(false)
})

test('macOS 0.7.7 checkpointed sidecars survive ownership preview, migration and cleanup', async () => {
  const f = await fixture()
  await checkpointedPair(f.index)
  await checkpointedPair(f.search)
  const names = await fs.readdir(join(f.directory, 'db'))
  const originals = await Promise.all(names.map(name => fs.readFile(join(f.directory, 'db', name))))
  expect((await prepareStorageMigration(f)).files).toBe(7)
  const result = await executeStorageMigration(f)
  expect(result.state, result.issues.join('\n')).toBe('validation-required')
  expect((await completeStorageMigration(f.binding, result.id!, hooks)).state).toBe('ready')
  for (const [i, name] of names.entries()) {
    expect(await fs.readFile(join(f.binding.internalDir, 'db', name))).toEqual(originals[i])
  }
  expect(await fs.readdir(f.shared)).toEqual(['settings.json'])
})

const cliSegment077 = 'cli-diagnostics.jsonl.1234.current.jsonl'
const cliEvent077 = '{"timestamp":"2026-01-02T03:04:05.006Z","level":"info","event":"init_started","data":{}}\n'
const corruption077 = {
  corruptLineCount: 1, sourceBytes: 2, sourceDigest: createHash('sha256').update('{\n').digest('hex'),
}
const export077 = 'echoflow-code-diagnostics-2026-01-02T03-04-05-006Z.tar.gz'
const diagnosticFiles077 = [
  { path: 'README.txt', content: `${PRODUCT_IDENTITY.storageName} diagnostics bundle\n\n` },
  { path: 'app-info.json', content: '{"appVersion":"0.7.7"}\n' },
  { path: 'diagnostics.jsonl', content: '' },
  { path: 'recent-errors.md', content: `# ${PRODUCT_IDENTITY.storageName} recent diagnostics\n` },
  { path: 'runtime-errors.log', content: '' },
  { path: 'cli-diagnostics.jsonl', content: cliEvent077 },
  { path: 'electron-host.log', content: 'opened\n' },
  { path: 'providers-summary.json', content: '{}\n' },
  { path: 'sessions-summary.json', content: '{}\n' },
  { path: 'local-index-status.json', content: '{"available":false}\n' },
]
const bundle077 = buildSimpleArchive(diagnosticFiles077)

for (const [relative, bytes] of [
  [cliSegment077, cliEvent077.repeat(2)],
  ['cli-diagnostics.jsonl.1234.1767323045006-1.jsonl', cliEvent077],
  ['cli-diagnostics.jsonl.1234.reclaimed.52da373b-02e1-4404-a668-54d63da4f668.jsonl', cliEvent077],
  ['cli-diagnostics.jsonl.reclaimed.fba7aedc-754d-4af8-8fb7-75b863aabbee.jsonl', cliEvent077],
  ['corruption-evidence.json', JSON.stringify(corruption077) + '\n'],
  ['corruption-evidence.pending.json', JSON.stringify(corruption077) + '\n'],
  [join('exports', export077), bundle077],
] as const) {
  test('0.7.7 diagnostics preserve ' + relative, async () => {
    const f = await fixture()
    const file = join(f.directory, 'diagnostics', relative)
    await fs.mkdir(dirname(file), { recursive: true })
    await fs.writeFile(file, bytes)
    const result = await migrateStartupStorage(f)
    expect(result.state, result.issues.join('\n')).toBe('validation-required')
    expect((await completeStorageMigration(f.binding, result.id!, hooks)).state).toBe('ready')
    expect(await fs.readFile(join(f.binding.internalDir, 'diagnostics', relative))).toEqual(Buffer.from(bytes))
    expect(await fs.readdir(f.shared)).toEqual(['settings.json'])
  })
}

for (const [reason, relative, bytes] of [
  ['foreign PID', 'cli-diagnostics.jsonl.other.current.jsonl', cliEvent077],
  ['zero sequence', 'cli-diagnostics.jsonl.1234.1767323045006-0.jsonl', cliEvent077],
  ['invalid reclamation ID', 'cli-diagnostics.jsonl.1234.reclaimed.other.jsonl', cliEvent077],
  ['non-v4 UUID', 'cli-diagnostics.jsonl.reclaimed.52da373b-02e1-1404-a668-54d63da4f668.jsonl', cliEvent077],
  ['misplaced segment', join('exports', cliSegment077), cliEvent077],
  ['foreign second line', cliSegment077, cliEvent077 + '{"event":"foreign"}\n'],
  ['bad digest', 'corruption-evidence.json', JSON.stringify({ ...corruption077, sourceDigest: 'bad' })],
  ['negative size', 'corruption-evidence.pending.json', JSON.stringify({ ...corruption077, sourceBytes: -1 })],
  ['fractional count', 'corruption-evidence.json', JSON.stringify({ ...corruption077, corruptLineCount: 1.5 })],
  ['future evidence', 'corruption-evidence.json', JSON.stringify({ ...corruption077, schemaVersion: 2 })],
  ['misplaced export', export077, bundle077],
  ['invalid date', join('exports', export077.replace('01-02', '02-30')), bundle077],
  ['foreign archive', join('exports', export077), buildSimpleArchive([{ path: 'other', content: 'foreign' }])],
  ['foreign title', join('exports', export077), buildSimpleArchive([
    { path: 'README.txt', content: 'foreign' }, ...diagnosticFiles077.slice(1),
  ])],
  ['invalid gzip', join('exports', export077), 'not an archive'],
] as const) {
  test('0.7.7 diagnostics reject ' + reason, async () => {
    const f = await fixture()
    const file = join(f.directory, 'diagnostics', relative)
    await fs.mkdir(dirname(file), { recursive: true })
    await fs.writeFile(file, bytes)
    await expect(prepareStorageMigration(f)).rejects.toThrow()
    expect(await fs.readFile(file)).toEqual(Buffer.from(bytes))
    expect(await fs.exists(f.binding.root)).toBe(false)
  })
}

test('0.7.7 diagnostics reject a linked CLI segment', async () => {
  const f = await fixture()
  const file = join(f.directory, 'diagnostics', cliSegment077)
  await fs.writeFile(file, cliEvent077)
  await fs.link(file, join(home, 'other'))
  await expect(prepareStorageMigration(f)).rejects.toThrow('independent regular file')
  expect(await fs.readFile(file, 'utf8')).toBe(cliEvent077)
})

test('0.7.7 diagnostics reject a same-byte export replacement during inspection', async () => {
  const f = await fixture()
  const file = join(f.directory, 'diagnostics', 'exports', export077)
  await fs.mkdir(dirname(file))
  await fs.writeFile(file, bundle077)
  const read = fs.readFile
  const swap = spyOn(fs, 'readFile').mockImplementation((async (...args: Parameters<typeof fs.readFile>) => {
    const bytes = await read(...args)
    if (args[0] === file) {
      await fs.rename(file, join(home, 'original'))
      await fs.writeFile(file, bundle077)
    }
    return bytes
  }) as typeof fs.readFile)
  try {
    await expect(prepareStorageMigration(f)).rejects.toThrow('identity or bytes changed')
  } finally { swap.mockRestore() }
  expect(await fs.exists(f.binding.root)).toBe(false)
})

test.each(['checkpointed', 'foreign table', 'future version', 'unknown export'])('macOS 0.7.7 scheduled history and diagnostics with %s', async kind => {
  const f = await fixture()
  const scheduled = join(f.directory, 'db', 'scheduled-runs-v1.sqlite')
  const db = new Database(scheduled)
  try {
    migrateScheduledRunIndexDatabase(db)
    db.exec(`INSERT INTO scheduled_runs (run_id, task_id, started_at, started_at_ms, status, has_output, has_error, source_ordinal, revision)
      VALUES ('run-77', 'task-77', '2026-01-01T00:00:00Z', 1767225600000, 'completed', 1, 0, 0, 1)`)
    if (kind === 'foreign table') db.exec('CREATE TABLE unrelated (value TEXT)')
    if (kind === 'future version') db.exec('PRAGMA user_version = 3')
  } finally { db.close() }
  const diagnostics = join(f.directory, 'diagnostics')
  await fs.mkdir(join(diagnostics, 'exports'))
  await fs.writeFile(join(diagnostics, 'runtime-errors.log'), 'fixture error\n')
  await fs.writeFile(join(diagnostics, 'diagnostics.jsonl'), '{"fixture":true}\n')
  if (kind === 'unknown export') await fs.writeFile(join(diagnostics, 'exports', 'other'), 'foreign')
  for (const file of [f.index, f.search, scheduled]) await checkpointedPair(file)
  const original = await fs.readFile(scheduled)
  if (kind !== 'checkpointed') {
    await expect(prepareStorageMigration(f)).rejects.toThrow('Unproven legacy product')
    expect(await fs.readFile(scheduled)).toEqual(original)
    expect(await fs.exists(f.binding.root)).toBe(false)
    return
  }
  expect((await prepareStorageMigration(f)).files).toBe(12)
  const result = await executeStorageMigration(f)
  expect(result.state, result.issues.join('\n')).toBe('validation-required')
  expect((await completeStorageMigration(f.binding, result.id!, hooks)).state).toBe('ready')
  const target = join(f.binding.internalDir, 'db', 'scheduled-runs-v1.sqlite')
  expect(await fs.readFile(target)).toEqual(original)
  const history = new Database(target, { readonly: true })
  try {
    expect(history.query('SELECT task_id, status FROM scheduled_runs').get()).toEqual({ task_id: 'task-77', status: 'completed' })
  } finally { history.close() }
  expect(await fs.readFile(join(f.binding.internalDir, 'diagnostics', 'diagnostics.jsonl'), 'utf8')).toBe('{"fixture":true}\n')
  expect(await fs.readdir(f.shared)).toEqual(['settings.json'])
})

test.each(['missing-wal', 'missing-shm', 'nonempty-wal', 'short-shm', 'journal'])('rejects %s in the unmarked 0.7.7 layout', async kind => {
  const f = await fixture()
  await checkpointedPair(f.search)
  if (kind === 'missing-wal') await fs.unlink(f.search + '-wal')
  if (kind === 'missing-shm') await fs.unlink(f.search + '-shm')
  if (kind === 'nonempty-wal') await fs.writeFile(f.search + '-wal', 'pending')
  if (kind === 'short-shm') await fs.truncate(f.search + '-shm', 42)
  if (kind === 'journal') await fs.writeFile(f.search + '-journal', '')
  await expect(prepareStorageMigration(f)).rejects.toThrow('Unproven legacy product subtree')
  expect(await fs.exists(f.binding.root)).toBe(false)
})

test.skipIf(process.platform !== 'linux')('0.7.7 Linux splits Chromium and product data between the two XDG directories', async () => {
  const oldConfig = process.env.XDG_CONFIG_HOME
  const oldData = process.env.XDG_DATA_HOME
  process.env.XDG_CONFIG_HOME = join(home, 'config')
  process.env.XDG_DATA_HOME = join(home, 'data')
  try {
    const binding = resolveStorageBinding({ env: { XDG_DATA_HOME: process.env.XDG_DATA_HOME } })
    const profile = join(process.env.XDG_CONFIG_HOME, PRODUCT_IDENTITY.storageName)
    const marker = join(binding.root, 'app.json')
    const previous = { owner: PRODUCT_IDENTITY.storageName, appId: 'com.echoflow.code.desktop', schemaVersion: 1, extra: 77 }
    await fs.mkdir(binding.root, { recursive: true })
    await fs.writeFile(marker, JSON.stringify(previous))
    await fs.mkdir(profile, { recursive: true })
    await fs.writeFile(join(profile, 'Preferences'), '{}')
    const sources = await discoverHeadlessStorageSources(binding)
    expect(sources).toEqual([{ directory: profile, markerRoot: profile }])
    const plan = { binding, sources }
    await expect(prepareStorageMigration(plan)).rejects.toThrow('ownership')
    for (const name of [LEGACY_SESSION_PARTITIONS.workspaceBrowser.slice(8), 'echoflow-site-login', 'echoflow-dedicated-login']) {
      await fs.mkdir(join(profile, 'Partitions', name), { recursive: true })
    }
    await fs.writeFile(join(profile, 'app.json'), JSON.stringify({ ...previous, schemaVersion: 2 }))
    await expect(prepareStorageMigration(plan)).rejects.toThrow('ownership')
    await fs.unlink(join(profile, 'app.json'))
    expect((await prepareStorageMigration(plan)).files).toBe(1)
    expect(await fs.readFile(marker, 'utf8')).toBe(JSON.stringify(previous))
    const result = await executeStorageMigration({ ...plan, hooks })
    expect(result.state, result.issues.join('\n')).toBe('validation-required')
    const completed = await completeStorageMigration(binding, result.id!, hooks, async () => {})
    expect(completed.state, completed.issues.join('\n')).toBe('ready')
    expect(JSON.parse(await fs.readFile(marker, 'utf8'))).toEqual({ ...buildEchoFlowOwnershipMarker(), extra: 77 })
    expect(await fs.readFile(join(binding.root, 'Preferences'), 'utf8')).toBe('{}')
    expect(await discoverHeadlessStorageSources(binding)).toEqual([])
  } finally {
    if (oldConfig === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = oldConfig
    if (oldData === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = oldData
  }
})

test('rejects a replaced search index between collection and private inspection', async () => {
  const f = await fixture()
  const original = await fs.readFile(f.search)
  const copyFile = fs.copyFile
  const replace = spyOn(fs, 'copyFile').mockImplementation(async (source, target, flags) => {
    await copyFile(source, target, flags)
    if (source === f.index) {
      await fs.rename(f.search, join(home, 'retained.sqlite'))
      await fs.writeFile(f.search, original)
    }
  })
  try {
    await expect(prepareStorageMigration(f)).rejects.toThrow('Legacy database changed during ownership inspection')
  } finally { replace.mockRestore() }
  expect(await fs.readFile(f.search)).toEqual(original)
  expect(await fs.exists(f.binding.root)).toBe(false)
})

for (const kind of ['wrong-parent', 'wrong-name', 'omitted-sibling', 'flat', 'foreign', 'older', 'future', 'foreign-search',
  'future-search', 'future-devices', 'extra-file', 'extra-directory', 'missing-log', 'linked-db'] as const) {
  test(`rejects ${kind} evidence without claiming any shared data`, async () => {
    const f = await fixture(kind === 'wrong-parent' ? 'other' : '.claude', kind === 'wrong-name' ? 'echoflow-code' : undefined)
    const db = join(f.directory, 'db')
    if (kind === 'omitted-sibling') await fs.mkdir(join(f.shared, 'echoflow-code'))
    if (kind === 'flat') await fs.rename(f.index, join(f.directory, 'index-v1.sqlite'))
    if (kind === 'extra-file') await fs.writeFile(join(db, 'unknown.json'), settings)
    if (kind === 'future-devices') await fs.writeFile(join(f.directory, 'public-access-devices.json'), '{"version":2,"devices":[]}')
    if (kind === 'extra-directory') await fs.mkdir(join(f.directory, 'foreign'))
    if (kind === 'missing-log') await fs.unlink(join(f.directory, 'diagnostics/electron-host.log'))
    if (kind === 'linked-db') {
      const outside = join(home, 'outside')
      await fs.rename(db, outside)
      await fs.symlink(outside, db, 'junction')
    }
    const changes: Partial<Record<typeof kind, string>> = {
      foreign: 'DROP TABLE sessions', older: 'PRAGMA user_version = 7', future: 'PRAGMA user_version = 9',
      'foreign-search': 'DROP TRIGGER search_documents_after_delete', 'future-search': 'PRAGMA user_version = 2',
    }
    const sql = changes[kind]
    if (sql) {
      const database = new Database(kind.endsWith('-search') ? f.search : f.index)
      try { database.exec(sql) } finally { database.close() }
    }
    const original = await fs.readFile(f.search)
    await expect(prepareStorageMigration(f)).rejects.toThrow()
    expect((await executeStorageMigration(f)).state).toBe('blocked')
    expect(await fs.readFile(f.search)).toEqual(original)
    expect(await fs.readFile(join(f.shared, 'settings.json'), 'utf8')).toBe(settings)
    expect(await fs.exists(join(f.shared, 'app.json'))).toBe(false)
    expect(await fs.exists(join(f.binding.internalDir, 'db'))).toBe(false)
  })
}
