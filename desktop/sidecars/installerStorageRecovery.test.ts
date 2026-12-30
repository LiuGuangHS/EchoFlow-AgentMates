import { afterEach, expect, test } from 'bun:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { buildEchoFlowOwnershipMarker, resolveStorageBinding } from '../../src/utils/echoFlowConfigRoot'
import { acquireStorageWriter, armStorageHandoff, completeStorageMigration, executeStorageMigration, legacyStorageArchive, prepareStorageHandoff, prepareStorageMigration, readStorageHandoff, readStorageLocation, readStorageMigrationStatus, storageLocationFile, type StorageMigrationHooks } from '../../src/services/storageMigration'
import { recoverInstallerStorage, parseInstallerRecoveryArgs } from './installerStorageRecovery'

const directories: string[] = []
afterEach(async () => {
  for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true })
})
async function fixture() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'installer-storage-recovery-'))
  directories.push(home)
  const install = path.join(home, 'old install')
  const source = path.join(install, 'CLAUDE_CONFIG_DIR')
  const profile = path.join(home, 'legacy profile')
  const env = { HOME: home, USERPROFILE: home, XDG_DATA_HOME: path.join(home, 'data'), LOCALAPPDATA: path.join(home, 'Local'), APPDATA: path.join(home, 'Roaming') }
  const binding = resolveStorageBinding({ env, homeDir: home })
  await fs.mkdir(source, { recursive: true })
  await fs.mkdir(profile)
  await fs.writeFile(path.join(source, 'app.json'), JSON.stringify({ ...buildEchoFlowOwnershipMarker(), unknownOwner: 42 }))
  await fs.writeFile(path.join(source, 'settings.json'), '{"unknown":{"future":42}}')
  await fs.writeFile(path.join(source, 'opaque.bin'), Buffer.from([0, 255, 1, 128]))
  const mode = JSON.stringify({ mode: 'portable', portable_dir: source, unknown: { future: 42 } })
  await fs.writeFile(path.join(profile, 'app-mode.json'), mode)
  const hooks: StorageMigrationHooks = {
    // Private fixtures have no external writers; this is not Windows inventory qualification.
    platform: 'linux', assertQuiescent: async () => {},
  }
  const request = { source, profile, installDirs: [install], env }
  return { home, source, profile, binding, mode, hooks, request }
}

async function tauriPortableFixture() {
  const { source, profile, binding, hooks, request } = await fixture()
  // Tauri at 47cc63c40 wrote the default selection in both locations. Distinct bytes expose swapped archives.
  const selection = { mode: 'portable', portable_dir: null }
  const modes = [
    { directory: source, raw: JSON.stringify(selection, null, 2) },
    { directory: profile, raw: JSON.stringify({ ...selection, unknown: { future: 42 } }) },
  ]
  for (const { directory, raw } of modes) await fs.writeFile(path.join(directory, 'app-mode.json'), raw)
  async function expectOriginals() {
    for (const { directory, raw } of modes) {
      expect(await fs.readFile(path.join(directory, 'app-mode.json'), 'utf8')).toBe(raw)
    }
    expect(await fs.readFile(path.join(source, 'settings.json'), 'utf8')).toBe('{"unknown":{"future":42}}')
    expect(await fs.readFile(path.join(source, 'opaque.bin'))).toEqual(Buffer.from([0, 255, 1, 128]))
  }
  async function expectRefusedTwice(error: string) {
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(recoverInstallerStorage(request, { hooks })).rejects.toThrow(error)
      await expectOriginals()
      expect(await readStorageHandoff(source, binding.root)).toBeUndefined()
      expect(await readStorageMigrationStatus(binding)).toBeNull()
      expect(await fs.exists(binding.root)).toBe(false)
    }
  }
  return { source, binding, hooks, request, modes, expectOriginals, expectRefusedTwice }
}

test('the installer cannot retain an arbitrary second profile before removing the old version', async () => {
  const f = await fixture()
  const args = ['--profile', f.profile, '--install-dir', f.request.installDirs[0]!, '--retained-browser', f.source]
  const request = parseInstallerRecoveryArgs(args)
  expect(request.retainedBrowser).toBe(f.source)
  expect(() => parseInstallerRecoveryArgs([...args, '--retained-browser', f.profile])).toThrow('Duplicate')
  await expect(recoverInstallerStorage({ ...request, env: f.request.env })).rejects.toThrow('Unresolved Windows profile')
  expect(await fs.readFile(path.join(f.source, 'settings.json'), 'utf8')).toBe('{"unknown":{"future":42}}')
  expect(await fs.exists(f.binding.root)).toBe(false)
})

test('installer bridge uses R and shared receipts, preserving unknown bytes without a recovered pointer', async () => {
  const f = await fixture()
  const result = await recoverInstallerStorage(f.request, { hooks: f.hooks })
  expect(result.root).toBe(f.binding.root)
  expect(result.state).toBe('ready')
  expect(await fs.readFile(path.join(f.binding.root, 'settings.json'), 'utf8')).toBe('{"unknown":{"future":42}}')
  expect(await fs.readFile(path.join(f.binding.root, 'opaque.bin'))).toEqual(Buffer.from([0, 255, 1, 128]))
  expect(JSON.parse(await fs.readFile(path.join(f.binding.root, 'app.json'), 'utf8')).unknownOwner).toBe(42)
  expect(await fs.exists(path.join(f.binding.root, 'app-mode.json'))).toBe(false)
  expect(await fs.readFile(path.join(f.binding.root, legacyStorageArchive(f.profile), 'app-mode.json'), 'utf8')).toBe(f.mode)
  expect(await fs.exists(path.join(f.profile, 'app-mode.json'))).toBe(false)
  expect(await fs.exists(f.source)).toBe(false)
  expect((await readStorageMigrationStatus(f.binding))?.state).toBe('ready')
  expect((await fs.readdir(f.home)).some(name => name.startsWith('Recovered-'))).toBe(false)
})

test('owned Tauri portable data with null paths resumes validation and archives both selections', async () => {
  const f = await tauriPortableFixture()
  await expect(recoverInstallerStorage(f.request, {
    hooks: f.hooks, validateRestrictedStartup: async () => { throw new Error('interrupted validation') },
  })).rejects.toThrow('interrupted validation')
  const pending = await readStorageMigrationStatus(f.binding)
  expect(pending?.state).toBe('validation-required')
  await f.expectOriginals()

  const result = await recoverInstallerStorage(f.request, { hooks: f.hooks })
  expect(result).toEqual({ root: f.binding.root, state: 'ready' })
  expect(await readStorageMigrationStatus(f.binding)).toMatchObject({ id: pending?.id, state: 'ready' })
  for (const { directory, raw } of f.modes) {
    expect(await fs.readFile(path.join(result.root, legacyStorageArchive(directory), 'app-mode.json'), 'utf8')).toBe(raw)
    expect(await fs.exists(path.join(directory, 'app-mode.json'))).toBe(false)
  }
  expect(await fs.exists(path.join(result.root, 'app-mode.json'))).toBe(false)
  expect(await fs.exists(f.source)).toBe(false)
  expect(await fs.readFile(path.join(result.root, 'settings.json'), 'utf8')).toBe('{"unknown":{"future":42}}')
  expect(await fs.readFile(path.join(result.root, 'opaque.bin'))).toEqual(Buffer.from([0, 255, 1, 128]))
  expect(JSON.parse(await fs.readFile(path.join(result.root, 'app.json'), 'utf8')).unknownOwner).toBe(42)
})

test('two Tauri null selections cannot establish ownership, even on retry', async () => {
  const f = await tauriPortableFixture()
  const marker = path.join(f.source, 'app.json')
  await fs.unlink(marker)
  await f.expectRefusedTwice('Unproven or future storage ownership')
  expect(await fs.exists(marker)).toBe(false)
})

test('Tauri null selections with EBWebView require native validation even on retry', async () => {
  const f = await tauriPortableFixture()
  const marker = path.join(f.source, 'app.json')
  const originalMarker = await fs.readFile(marker)
  const nativeState = path.join(f.source, 'EBWebView', 'Local State')
  await fs.mkdir(path.dirname(nativeState))
  await fs.writeFile(nativeState, 'native fixture')
  await f.expectRefusedTwice('restricted native desktop validation')
  expect(await fs.readFile(marker)).toEqual(originalMarker)
  expect(await fs.readFile(nativeState, 'utf8')).toBe('native fixture')
})

test('native Chromium validation failure retains the entire source and raw selection and never accepts', async () => {
  const f = await fixture()
  await fs.mkdir(path.join(f.source, 'Local Storage'))
  await fs.writeFile(path.join(f.source, 'Local Storage', 'unknown.log'), 'native fixture')
  await expect(recoverInstallerStorage(f.request, { hooks: f.hooks })).rejects.toThrow('restricted native desktop validation')
  expect(await fs.readFile(path.join(f.source, 'settings.json'), 'utf8')).toBe('{"unknown":{"future":42}}')
  expect(await fs.readFile(path.join(f.source, 'Local Storage', 'unknown.log'), 'utf8')).toBe('native fixture')
  expect(await fs.readFile(path.join(f.profile, 'app-mode.json'), 'utf8')).toBe(f.mode)
  expect(await readStorageMigrationStatus(f.binding)).toBeNull()
  expect(await readStorageHandoff(f.source, f.binding.root)).toBeUndefined()
  await expect(recoverInstallerStorage(f.request, { hooks: f.hooks })).rejects.toThrow('restricted native desktop validation')
  expect(await fs.exists(f.source)).toBe(true)
})

test('restricted failure can roll forward through the same transaction without replaying accepted data', async () => {
  const f = await fixture()
  await expect(recoverInstallerStorage(f.request, {
    hooks: f.hooks, validateRestrictedStartup: async () => { throw new Error('interrupted validation') },
  })).rejects.toThrow('interrupted validation')
  const pending = await readStorageMigrationStatus(f.binding)
  expect(pending?.state).toBe('validation-required')
  const handoff = await readStorageHandoff(f.source, f.binding.root)
  expect(handoff).toBeDefined()
  await expect(acquireStorageWriter({ root: f.source, internalDir: path.join(f.source, 'echoflow-code'), selection: 'explicit' })).rejects.toThrow('pending cold handoff')
  expect(await fs.readFile(path.join(f.profile, 'app-mode.json'), 'utf8')).toBe(f.mode)
  await recoverInstallerStorage(f.request, { hooks: f.hooks })
  expect((await readStorageMigrationStatus(f.binding))?.id).toBe(pending?.id)
  expect((await readStorageMigrationStatus(f.binding))?.state).toBe('ready')
})

test('settings and a portable pointer alone do not prove ownership', async () => {
  const f = await fixture()
  await fs.unlink(path.join(f.source, 'app.json'))
  await expect(recoverInstallerStorage(f.request, { hooks: f.hooks })).rejects.toThrow(/ownership/)
  expect(await fs.readFile(path.join(f.profile, 'app-mode.json'), 'utf8')).toBe(f.mode)
  expect(await fs.exists(path.join(f.source, 'opaque.bin'))).toBe(true)
})

test('installer cannot select a target, runtime or metadata below an install root', async () => {
  const f = await fixture()
  await expect(recoverInstallerStorage({ ...f.request, env: { ...f.request.env, CLAUDE_CONFIG_DIR: f.source } }, { hooks: f.hooks })).rejects.toThrow(/managed/)
  await expect(recoverInstallerStorage({ ...f.request, installDirs: [f.home] }, { hooks: f.hooks })).rejects.toThrow(/install directory/)
  expect(await fs.readFile(path.join(f.profile, 'app-mode.json'), 'utf8')).toBe(f.mode)
})

test('a quiescence failure never cleans source or original mode', async () => {
  const f = await fixture()
  await expect(recoverInstallerStorage(f.request, {
    hooks: { ...f.hooks, assertQuiescent: async () => { throw new Error('offline inventory refuses') } },
  })).rejects.toThrow('offline inventory refuses')
  expect(await fs.readFile(path.join(f.source, 'opaque.bin'))).toEqual(Buffer.from([0, 255, 1, 128]))
  expect(await fs.readFile(path.join(f.profile, 'app-mode.json'), 'utf8')).toBe(f.mode)
  expect(await readStorageHandoff(f.source, f.binding.root)).toBeUndefined()
  expect(await readStorageMigrationStatus(f.binding)).toBeNull()
})

test('unqualified native owners cannot arm a handoff, even with a permissive fixture validator', async () => {
  for (const name of ['IndexedDB', 'Service Worker', 'EBWebView']) {
    const f = await fixture()
    await fs.mkdir(path.join(f.source, name))
    await expect(recoverInstallerStorage(f.request, {
      hooks: f.hooks, validateRestrictedStartup: async () => {},
    })).rejects.toThrow('restricted native desktop validation')
    expect(await readStorageHandoff(f.source, f.binding.root)).toBeUndefined()
    expect(await readStorageMigrationStatus(f.binding)).toBeNull()
    expect(await fs.exists(path.join(f.source, 'app.json'))).toBe(true)
  }
})

test('in-place profile controls are archived without leaving a live selection', async () => {
  const f = await fixture()
  await fs.mkdir(f.binding.root, { recursive: true })
  await fs.copyFile(path.join(f.source, 'app.json'), path.join(f.binding.root, 'app.json'))
  await fs.rename(path.join(f.profile, 'app-mode.json'), path.join(f.binding.root, 'app-mode.json'))
  await recoverInstallerStorage({ ...f.request, profile: f.binding.root }, { hooks: f.hooks })
  expect(await fs.exists(path.join(f.binding.root, 'app-mode.json'))).toBe(false)
  expect(await fs.readFile(path.join(f.binding.root, legacyStorageArchive(f.binding.root), 'app-mode.json'), 'utf8')).toBe(f.mode)
})

test.each(['completed', 'failed', 'cancelled'])('terminal receipts retain their raw history without revalidating historical directories (%s)', async stage => {
  const f = await fixture()
  const oldSource = path.join(f.home, 'removed historical source')
  const oldTarget = path.join(f.home, 'removed historical target')
  const raw = JSON.stringify({ version: 1, status: { id: 'legacy', stage, sourceDir: oldSource, targetDir: oldTarget }, oldMode: null, stagingDir: path.join(oldTarget, '.cc-haha-migration-legacy'), manifest: [], createdCredentials: [], credentials: [], unknown: { future: 42 } }, null, 2)
  await fs.writeFile(path.join(f.profile, 'data-migration-v1.json'), raw)
  await recoverInstallerStorage(f.request, { hooks: f.hooks })
  expect(await fs.readFile(path.join(f.binding.root, legacyStorageArchive(f.profile), 'data-migration-v1.json'), 'utf8')).toBe(raw)
  expect(await fs.exists(path.join(f.profile, 'data-migration-v1.json'))).toBe(false)
})

test('a pre-transaction launcher crash reuses the shared pending request', async () => {
  const f = await fixture()
  const plan = await prepareStorageMigration({ binding: f.binding, sources: [{ directory: f.source, markerRoot: f.source }] })
  const launch = await armStorageHandoff(await prepareStorageHandoff(plan), crypto.randomUUID())
  await expect(recoverInstallerStorage(f.request, {
    hooks: f.hooks, validateRestrictedStartup: async () => { throw new Error('pause') },
  })).rejects.toThrow('pause')
  expect(await readStorageHandoff(f.source, f.binding.root)).toEqual(launch)
  await recoverInstallerStorage(f.request, { hooks: f.hooks })
  expect((await readStorageMigrationStatus(f.binding))?.state).toBe('ready')
})

test('an absent old metadata profile is not created as a second storage root', async () => {
  const f = await fixture()
  await fs.rm(f.profile, { recursive: true })
  await recoverInstallerStorage(f.request, { hooks: f.hooks })
  expect(await fs.exists(f.profile)).toBe(false)
  expect(await fs.exists(path.join(f.binding.root, 'settings.json'))).toBe(true)
})

test('a source alias is rejected rather than erasing its link identity', async () => {
  const f = await fixture()
  const alias = path.join(f.request.installDirs[0]!, 'source alias')
  await fs.symlink(f.source, alias, process.platform === 'win32' ? 'junction' : 'dir')
  await expect(recoverInstallerStorage({ ...f.request, source: alias }, { hooks: f.hooks })).rejects.toThrow('path contains a link')
  expect(await readStorageHandoff(f.source, f.binding.root)).toBeUndefined()
  expect(await fs.exists(path.join(f.source, 'opaque.bin'))).toBe(true)
})

test('a completed transaction is recovered without requiring its retired source', async () => {
  const f = await fixture()
  await recoverInstallerStorage(f.request, { hooks: f.hooks })
  const completed = await readStorageMigrationStatus(f.binding)
  expect(await fs.exists(f.source)).toBe(false)
  await recoverInstallerStorage(f.request, { hooks: f.hooks })
  expect((await readStorageMigrationStatus(f.binding))?.id).toBe(completed?.id)
})

test('a pending Windows split import blocks installer handoff before it can retire the source', async () => {
  const f = await fixture()
  const split = path.join(f.binding.internalDir, 'migration-history', 'windows-split-v1')
  await fs.mkdir(split, { recursive: true })
  await fs.writeFile(path.join(f.binding.root, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
  const pending = path.join(split, 'pending.json')
  const receipt = JSON.stringify({ version: 1, digest: 'a'.repeat(64), provider: 'b'.repeat(64), extra: 42 })
  await fs.writeFile(pending, receipt)

  await expect(recoverInstallerStorage(f.request, { hooks: f.hooks })).rejects.toThrow('Windows profile import is pending')
  expect(await readStorageHandoff(f.source, f.binding.root)).toBeUndefined()
  expect(await readStorageMigrationStatus(f.binding)).toBeNull()
  expect(await fs.readFile(pending, 'utf8')).toBe(receipt)
  expect(await fs.readFile(path.join(f.source, 'opaque.bin'))).toEqual(Buffer.from([0, 255, 1, 128]))
  expect(await fs.readFile(path.join(f.profile, 'app-mode.json'), 'utf8')).toBe(f.mode)
})

test('a ready migration journal cannot mask a pending Windows split import after source retirement', async () => {
  const f = await fixture()
  await recoverInstallerStorage(f.request, { hooks: f.hooks })
  expect(await fs.exists(f.source)).toBe(false)
  const request = { ...f.request, source: undefined }
  const split = path.join(f.binding.internalDir, 'migration-history', 'windows-split-v1')
  await fs.mkdir(split, { recursive: true })
  const pending = path.join(split, 'pending.json')
  const accepted = path.join(split, 'accepted.json')
  const receipt = JSON.stringify({ version: 1, digest: 'a'.repeat(64), provider: 'b'.repeat(64), extra: 42 })
  await fs.writeFile(pending, receipt)
  await expect(recoverInstallerStorage(request)).rejects.toThrow('Windows profile import is pending')
  await fs.rename(pending, accepted)
  await expect(recoverInstallerStorage(request)).resolves.toEqual({ root: f.binding.root, state: 'ready' })

  for (const raw of ['{"version":99,"future":true}', '{"version":']) {
    await fs.writeFile(pending, raw)
    await expect(recoverInstallerStorage(request)).rejects.toThrow('Windows profile import is pending')
    expect(await fs.readFile(pending, 'utf8')).toBe(raw)
    expect(await fs.readFile(accepted, 'utf8')).toBe(receipt)
  }
})

test('a retry with no discoverable source refuses an accepted transaction at the default destination', async () => {
  const f = await fixture()
  let journalFile = ''
  let accepted = ''
  await recoverInstallerStorage(f.request, { hooks: {
    ...f.hooks,
    cleanupResources: async transaction => {
      journalFile = path.join(transaction, 'journal.json')
      accepted = await fs.readFile(journalFile, 'utf8')
    },
  } })
  expect(await fs.exists(f.source)).toBe(false)
  expect(await fs.exists(path.join(f.profile, 'app-mode.json'))).toBe(false)
  const ready = await fs.readFile(journalFile, 'utf8')
  expect(JSON.parse(accepted).phase).toBe('accepted')
  const request = { ...parseInstallerRecoveryArgs(['--profile', f.profile, '--install-dir', f.request.installDirs[0]!]), env: f.request.env }
  await expect(recoverInstallerStorage(request)).resolves.toEqual({ root: f.binding.root, state: 'ready' })

  // Simulate a crash after source retirement with the previous durable journal still in place.
  await fs.writeFile(journalFile, accepted)
  expect((await readStorageMigrationStatus(f.binding))?.state).toBe('cleanup-pending')
  await expect(recoverInstallerStorage(request)).rejects.toThrow('Finish storage recovery in the application before upgrading (cleanup-pending)')
  expect(await fs.readFile(journalFile, 'utf8')).toBe(accepted)
  expect(await fs.exists(f.source)).toBe(false)
  expect(await fs.readFile(path.join(f.binding.root, 'settings.json'), 'utf8')).toBe('{"unknown":{"future":42}}')
  await fs.writeFile(journalFile, ready)
  await expect(recoverInstallerStorage(request)).resolves.toEqual({ root: f.binding.root, state: 'ready' })
})

test('installer refuses an unrelated active directory before arming or changing the portable selection', async () => {
  const f = await fixture()
  const directory = path.join(f.home, 'previous-root')
  await fs.mkdir(directory)
  await fs.copyFile(path.join(f.source, 'app.json'), path.join(directory, 'app.json'))
  const sources = [{ directory, markerRoot: directory }]
  const file = storageLocationFile(f.home)
  const active = resolveStorageBinding({ env: {}, roots: [path.join(f.home, 'active-root')] })
  const binding = { ...active, location: { file, moveSource: directory } }
  const plan = await prepareStorageMigration({ binding, sources })
  await armStorageHandoff(await prepareStorageHandoff(plan), crypto.randomUUID())
  const move = await executeStorageMigration({ binding, sources, hooks: f.hooks })
  expect(move.state).toBe('validation-required')
  expect((await completeStorageMigration(binding, move.id!, f.hooks)).state).toBe('ready')

  await expect(recoverInstallerStorage(f.request, { hooks: f.hooks })).rejects.toThrow('Installer source conflicts with the active storage directory')
  expect(readStorageLocation(file)).toBe(active.root)
  expect(await readStorageHandoff(f.source, f.binding.root)).toBeUndefined()
  expect(await fs.exists(f.binding.root)).toBe(false)
  expect(await fs.readFile(path.join(f.profile, 'app-mode.json'), 'utf8')).toBe(f.mode)
  expect(await fs.readFile(path.join(f.source, 'opaque.bin'))).toEqual(Buffer.from([0, 255, 1, 128]))
})

test('a request cannot resume a transaction belonging to a different source', async () => {
  const f = await fixture()
  await expect(recoverInstallerStorage(f.request, {
    hooks: f.hooks, validateRestrictedStartup: async () => { throw new Error('pause') },
  })).rejects.toThrow('pause')
  const other = path.join(f.request.installDirs[0]!, 'different source')
  await fs.mkdir(other)
  await fs.copyFile(path.join(f.source, 'app.json'), path.join(other, 'app.json'))
  await expect(recoverInstallerStorage({ ...f.request, source: other }, { hooks: f.hooks })).rejects.toThrow('conflicts with the existing storage transaction')
  expect((await readStorageMigrationStatus(f.binding))?.state).toBe('validation-required')
  expect(await fs.exists(path.join(f.source, 'opaque.bin'))).toBe(true)
})

test('source replacement after preview is rejected before arming', async () => {
  const f = await fixture()
  let calls = 0
  await expect(recoverInstallerStorage(f.request, {
    hooks: { ...f.hooks, assertQuiescent: async () => {
      if (++calls !== 2) return
      await fs.rename(f.source, `${f.source}-original`)
      await fs.mkdir(f.source)
      await fs.copyFile(path.join(`${f.source}-original`, 'app.json'), path.join(f.source, 'app.json'))
    } },
  })).rejects.toThrow('Migration directory was replaced')
  expect(await readStorageHandoff(f.source, f.binding.root)).toBeUndefined()
  expect(await fs.readFile(path.join(`${f.source}-original`, 'opaque.bin'))).toEqual(Buffer.from([0, 255, 1, 128]))
  expect(await readStorageMigrationStatus(f.binding)).toBeNull()
})

test('an interrupted legacy receipt is never archived as terminal history', async () => {
  const f = await fixture()
  const target = path.join(f.home, 'old target')
  const raw = JSON.stringify({ version: 1, status: { id: 'legacy', stage: 'copying', sourceDir: f.source, targetDir: target }, oldMode: null, stagingDir: path.join(target, '.cc-haha-migration-legacy'), manifest: [], createdCredentials: [], credentials: [] })
  await fs.writeFile(path.join(f.profile, 'data-migration-v1.json'), raw)
  await expect(recoverInstallerStorage(f.request, { hooks: f.hooks })).rejects.toThrow('Finish legacy receipt recovery')
  expect(await fs.readFile(path.join(f.profile, 'data-migration-v1.json'), 'utf8')).toBe(raw)
  expect(await readStorageHandoff(f.source, f.binding.root)).toBeUndefined()
})

test('recovery arguments reject ambiguity and nonabsolute paths', () => {
  const root = path.resolve(os.tmpdir())
  expect(parseInstallerRecoveryArgs(['--source', root, '--profile', root, '--install-dir', root])).toEqual({ source: root, profile: root, installDirs: [root] })
  for (const args of [[], ['--source', 'relative'], ['--unknown', root], ['--source', root, '--source', root], ['--profile'], ['--install-dir', `${root}\0bad`]]) {
    expect(() => parseInstallerRecoveryArgs(args)).toThrow()
  }
})
