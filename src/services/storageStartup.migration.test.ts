import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'

const repository = resolve(import.meta.dir, '../..')
const homes: string[] = []

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function createStartup() {
  const home = mkdtempSync(join(tmpdir(), 'echoflow-headless-migration-'))
  homes.push(home)
  const root = join(home, 'selected')
  return async (body: string) => {
    const child = Bun.spawn([process.execPath, '--no-env-file', '--eval', `
    import { mock } from 'bun:test'
    import fs from 'node:fs/promises'
    import path from 'node:path'
    const home = process.env.HOME
    const root = process.env.CLAUDE_CONFIG_DIR
    globalThis.fetch = async () => { throw new Error('Unexpected network request') }
    let inventoryError = ''
    let onInventory
    // Keep process inventory and installation evidence private to the fixture.
    mock.module('./src/server/migrationInventory.ts', () => ({
      assertMigrationQuiescent: async (roots, owned) => {
        if (!roots.length || roots.some(value => !value.startsWith(home + path.sep))) throw new Error('Inventory escaped fixture')
        if (owned.length !== 1 || owned[0] !== process.pid) throw new Error('Unexpected owner exclusion')
        if (inventoryError) throw new Error(inventoryError)
        await onInventory?.()
      },
    }))
    if (process.platform === 'win32') {
      const validation = await import('./src/services/storageMigrationValidation.ts')
      const create = validation.createStorageMigrationHooks
      mock.module('./src/services/storageMigrationValidation.ts', () => ({
        ...validation, createStorageMigrationHooks: binding => ({ ...create(binding), hasIndependentWindowsInstall: async () => false }),
      }))
    }
    const { initializeProcessStorage, releaseProcessStorage } = await import('./src/services/storageStartup.ts')
    const { openLocalIndexDatabase } = await import('./src/server/services/localIndex/database.ts')
    const { buildEchoFlowOwnershipMarker } = await import('./src/utils/echoFlowConfigRoot.ts')
    const put = async (file, content) => {
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, content)
    }
    const providers = {
      schemaVersion: 1,
      providers: [{ id: 'fixture', presetId: 'custom', name: 'Fixture', baseUrl: 'https://fixture.invalid', apiKey: 'fake-key', models: { main: 'fixture', haiku: 'fixture', sonnet: 'fixture', opus: 'fixture' } }],
      activeId: 'fixture', extension: { preserve: true },
    }
    ${body}
    `], {
      cwd: repository,
      env: createSandboxedTestEnvironment(home, { CLAUDE_CONFIG_DIR: root }),
      stdout: 'pipe', stderr: 'pipe', timeout: 20_000,
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ])
    return { stdout, stderr, code }
  }
}

async function startup(body: string, seed?: string) {
  const run = createStartup()
  if (seed) expect(await run(seed)).toEqual({ stdout: '', stderr: '', code: 0 })
  return await run(body)
}

const pendingAcceptedMigration = `
  const { executeStorageMigration, completeStorageMigration } = await import('./src/services/storageMigration.ts')
  const { resolveStorageBinding } = await import('./src/utils/echoFlowConfigRoot.ts')
  const binding = resolveStorageBinding()
  const shared = path.join(home, '.claude')
  const retired = path.join(shared, 'cc-haha')
  const original = path.join(retired, 'opaque.bin')
  await put(original, 'accepted bytes')
  await put(path.join(retired, 'providers.json'), JSON.stringify(providers))
  const { upgradePersistentStorageValue } = await import('./src/server/services/persistentStorageMigrations.ts')
  const imported = await executeStorageMigration({
    binding, sources: [{ directory: retired, markerRoot: shared, ownership: 'legacy-internal', destination: 'echoflow-code' }],
    hooks: { assertQuiescent: async () => {}, platform: 'linux', upgradeJson: upgradePersistentStorageValue },
  })
  if (imported.state !== 'validation-required') throw new Error(JSON.stringify(imported))
  await fs.writeFile(original, 'temporary late bytes')
  const pending = await completeStorageMigration(binding, imported.id, { assertQuiescent: async () => {}, platform: 'linux' })
  if (pending.state !== 'cleanup-pending') throw new Error(JSON.stringify(pending))
  await fs.writeFile(original, 'accepted bytes')
`

describe('default headless migration admission', () => {
  test.each(['headless', 'desktop'])('%s archives opaque migration history only from an owned previous profile', async entry => {
    const result = await startup(`
      import assert from 'node:assert/strict'
      import { createHash, randomUUID } from 'node:crypto'
      const { PRODUCT_IDENTITY } = await import('./src/utils/productIdentity.generated.ts')
      const { prepareHeadlessStorage } = await import('./src/services/storageStartup.ts')
      const { discoverDesktopStorage, initializeDesktopStorage } = await import('./desktop/electron/services/desktopStorageStartup.ts')
      const parent = process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support') : process.env.XDG_CONFIG_HOME
      const profile = path.join(parent, PRODUCT_IDENTITY.legacyDesktopPackageNames[0])
      const internal = path.join(profile, 'echoflow-code')
      const migrations = path.join(internal, 'migrations')
      const history = path.join(migrations, 'old', 'journal.json')
      const marker = path.join(profile, 'app.json')
      const app = {
        getPath: name => name === 'home' ? home : name === 'exe' ? path.join(home, 'bin', 'app') : root,
        commandLine: { hasSwitch: () => false, getSwitchValue: () => '' },
      }
      const hooks = { platform: 'linux', assertQuiescent: async () => {} }
      const launch = () => ${JSON.stringify(entry)} === 'desktop'
        ? initializeDesktopStorage(discoverDesktopStorage(app, process.env, process.platform, home), hooks, async () => {})
        : prepareHeadlessStorage({ hooks, validateRestrictedStartup: async () => {} })
      const original = 'opaque historical bytes\\n'
      await put(history, original)
      await put(marker, '{}')
      await assert.rejects(launch(), /ownership/)
      await put(marker, JSON.stringify(buildEchoFlowOwnershipMarker()))
      const { migrationDirectoryIdentity } = await import('./src/services/storageMigration.ts')
      const id = randomUUID()
      const transaction = path.join(migrations, id)
      const journal = path.join(transaction, 'journal.json')
      await fs.mkdir(transaction)
      await assert.rejects(launch(), /Incomplete migration transaction/)
      const pending = {
        version: 2, id, root: profile, rootIdentity: await migrationDirectoryIdentity(profile),
        transactionIdentity: await migrationDirectoryIdentity(transaction), state: 'blocked', phase: 'copying',
        sources: [], entries: [], directories: [], issues: [],
      }
      await put(journal, JSON.stringify(pending))
      await assert.rejects(launch(), /Incomplete previous storage migration/)
      await put(journal, JSON.stringify({ ...pending, version: 999 }))
      await assert.rejects(launch(), /Unsupported storage transaction journal/)
      await fs.rename(journal, history)
      await fs.rmdir(transaction)
      await assert.rejects(launch(), /Unsupported storage transaction journal/)
      await put(history, original)
      await fs.mkdir(path.join(migrations, 'old', 'sources'))
      await assert.rejects(launch(), /Incomplete migration transaction/)
      await fs.rmdir(path.join(migrations, 'old', 'sources'))
      const linked = path.join(home, 'linked')
      await fs.link(history, linked)
      await assert.rejects(launch(), /independent regular file/)
      assert.equal(await fs.readFile(linked, 'utf8'), original)
      await fs.unlink(linked)
      await fs.symlink(path.dirname(history), path.join(migrations, 'alias'), 'junction')
      await assert.rejects(launch(), /link/i)
      await fs.unlink(path.join(migrations, 'alias'))
      assert.equal(await fs.exists(path.join(internal, 'storage-handoffs')), false)
      const scope = createHash('sha256').update(profile).update('\\0echoflow-code').digest('hex')
      const target = path.join(root, 'echoflow-code')
      const archived = path.join(target, 'migration-history', scope, 'migrations', 'old', 'journal.json')
      for (let boot = 0; boot < 2; boot++) {
        const lease = await launch()
        await lease.release()
        assert.equal(await fs.exists(profile), false)
        assert.equal(await fs.readFile(archived, 'utf8'), original)
      }
      await put(path.join(target, 'migrations', 'old', 'journal.json'), original)
      await assert.rejects(launch(), /Invalid storage transaction id/)
    `)
    expect(result).toEqual({ stdout: '', stderr: '', code: 0 })
  })

  test.each(['desktop', 'headless'])('%s waits for a complete Windows split snapshot before admitting writers', async entry => {
    const result = await startup(`
      import assert from 'node:assert/strict'
      const { PRODUCT_IDENTITY } = await import('./src/utils/productIdentity.generated.ts')
      const { seedWindowsSplitProfile, session, transcript } = await import('./scripts/quality-gate/package-smoke/windowsSplit.ts')
      const { prepareHeadlessStorage } = await import('./src/services/storageStartup.ts')
      const { discoverDesktopStorage, initializeDesktopStorage } = await import('./desktop/electron/services/desktopStorageStartup.ts')
      const { createStorageMigrationHooks } = await import('./src/services/storageMigrationValidation.ts')
      const { resolveStorageBinding } = await import('./src/utils/echoFlowConfigRoot.ts')
      process.env.LOCALAPPDATA = path.join(home, 'Local')
      const target = process.env.CLAUDE_CONFIG_DIR = path.join(process.env.LOCALAPPDATA, PRODUCT_IDENTITY.storageName)
      const binding = resolveStorageBinding({ roots: [target], env: {} })
      await fs.mkdir(binding.internalDir, { recursive: true })
      await put(path.join(target, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
      const { shared, old, sibling } = await seedWindowsSplitProfile(home, binding.internalDir)
      const app = {
        getPath: name => name === 'home' ? home : name === 'exe' ? path.join(home, 'install', 'app') : target,
        commandLine: { hasSwitch: () => false, getSwitchValue: () => '' },
      }
      const late = path.join(shared, 'projects', 'example', session, 'subagents', 'new.jsonl')
      let interrupted = true
      const hooks = {
        ...createStorageMigrationHooks(binding), platform: 'win32',
        assertQuiescent: async () => { throw new Error('unexpected whole-profile move') },
        lockWindowsSnapshot: async () => ({ check: async () => {}, release: async () => {} }),
        permissions: {
          preflight: async () => {}, restrictStaging: async () => {},
          preserve: async () => { if (interrupted) await fs.writeFile(late, 'late') },
        },
      }
      const launch = () => ${JSON.stringify(entry)} === 'desktop'
        ? initializeDesktopStorage(discoverDesktopStorage(app, process.env, 'win32', home), hooks, async () => {})
        : prepareHeadlessStorage({ hooks, validateRestrictedStartup: async () => {} })
      await assert.rejects(launch(), /changed during snapshot/)
      interrupted = false
      await assert.rejects(launch(), /changed after snapshot/)
      assert.equal(await fs.exists(path.join(target, transcript)), false)
      assert.equal(await fs.readFile(late, 'utf8'), 'late')
      await fs.rename(late, path.join(home, 'retained-late.jsonl'))
      const first = await launch()
      await first.release()
      await fs.unlink(path.join(target, transcript))
      const second = await launch()
      await second.release()
      assert.equal(await fs.exists(path.join(target, transcript)), false)
      assert.equal(await fs.exists(path.join(shared, transcript)), true)
      if (${JSON.stringify(entry)} === 'headless') {
        const receipt = path.join(binding.internalDir, 'migration-history', 'windows-split-v1', 'accepted.json')
        const original = await fs.readFile(receipt, 'utf8')
        const { digest, provider } = JSON.parse(original)
        const legacy = JSON.stringify({ version: 1, digest, provider })
        await fs.writeFile(receipt, legacy)
        const workspace = path.join(target, '.echoflow-index-inspection')
        const owner = path.join(workspace, 'owner.json')
        const bytes = path.join(workspace, 'index-v1.sqlite')
        await fs.mkdir(workspace)
        const afterEmpty = await launch()
        await afterEmpty.release()
        assert.equal(await fs.exists(workspace), false)
        const { hostname } = await import('node:os')
        const processOwner = { version: 1, host: hostname(), token: 'fixture', pid: process.pid }
        await put(owner, JSON.stringify(processOwner))
        await put(bytes, 'private snapshot')
        await assert.rejects(launch(), /already running/)
        assert.equal(await fs.readFile(bytes, 'utf8'), 'private snapshot')
        const exited = Bun.spawn([process.execPath, '--no-env-file', '-e', 'process.exit(0)'])
        assert.equal(await exited.exited, 0)
        await fs.writeFile(owner, JSON.stringify({ ...processOwner, pid: exited.pid }))
        const afterCrash = await launch()
        await afterCrash.release()
        assert.equal(await fs.exists(workspace), false)
        assert.equal(await fs.readFile(receipt, 'utf8'), legacy)
        assert.equal(await fs.exists(path.join(target, transcript)), false)
        await fs.writeFile(receipt, original)
      }
      // The old provider directory can disappear after Local has accepted both indexes.
      await fs.rename(old, path.join(home, 'retired-provider-index'))
      const wal = path.join(sibling, 'db', 'index-v1.sqlite-wal')
      const before = await fs.readFile(wal)
      const retained = await launch()
      await retained.release()
      assert.equal(await fs.exists(old), false)
      assert.equal(await fs.exists(path.join(target, transcript)), false)
      assert.deepEqual(await fs.readFile(wal), before)
      await fs.rename(shared, path.join(home, 'archived-shared'))
      const archived = await launch()
      await archived.release()
      const receipt = path.join(binding.internalDir, 'migration-history', 'windows-split-v1', 'accepted.json')
      const original = await fs.readFile(receipt, 'utf8')
      await fs.rename(receipt, path.join(home, 'saved-receipt'))
      await assert.rejects(launch(), /Missing Windows snapshot receipt/)
      const accepted = JSON.parse(original)
      const alias = transcript.replace('example', 'EXAMPLE')
      const later = transcript.replace('example', 'other')
      for (const bytes of [
        '{', JSON.stringify({ ...accepted, version: 999 }),
        JSON.stringify({ ...accepted, transcripts: [transcript, transcript] }),
        JSON.stringify({ ...accepted, transcripts: [alias, transcript] }),
        JSON.stringify({ ...accepted, transcripts: [later, transcript] }),
      ]) {
        await fs.writeFile(receipt, bytes)
        await assert.rejects(launch())
        assert.equal(await fs.readFile(receipt, 'utf8'), bytes)
      }
      await fs.writeFile(receipt, original)
      const recovered = await launch()
      await recovered.release()
      assert.equal(await fs.exists(path.join(target, transcript)), false)
    `)
    expect(result).toEqual({ stdout: '', stderr: '', code: 0 })
  })

  test.each(['desktop', 'headless'])('%s protects only the shared subtree with independent Windows install evidence', async entry => {
    const result = await startup(`
      import assert from 'node:assert/strict'
      const { LEGACY_INTERNAL_DIRNAMES } = await import('./src/shared/brandCompatibility.ts')
      const { prepareHeadlessStorage } = await import('./src/services/storageStartup.ts')
      const { discoverDesktopStorage, initializeDesktopStorage } = await import('./desktop/electron/services/desktopStorageStartup.ts')
      const { upgradePersistentStorageValue } = await import('./src/server/services/persistentStorageMigrations.ts')
      const legacy = LEGACY_INTERNAL_DIRNAMES[0]
      const shared = path.join(home, '.claude', legacy)
      const owned = path.join(root, legacy)
      const original = JSON.stringify(providers)
      await put(path.join(shared, 'providers.json'), original)
      await put(path.join(shared, 'external.bin'), 'external')
      await put(path.join(root, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
      await put(path.join(owned, 'owned.bin'), 'owned')
      const app = {
        getPath: name => name === 'home' ? home : name === 'exe' ? path.join(home, 'install', 'app') : root,
        commandLine: { hasSwitch: () => false, getSwitchValue: () => '' },
      }
      let installed = true
      const hooks = {
        platform: 'win32', hasIndependentWindowsInstall: async () => installed,
        permissions: { preflight: async () => {}, preserve: async () => {}, restrictStaging: async () => {} },
        assertQuiescent: async roots => { if (installed) assert(!roots.includes(shared)) },
        upgradeJson: upgradePersistentStorageValue,
      }
      const launch = () => ${JSON.stringify(entry)} === 'desktop'
        ? initializeDesktopStorage(discoverDesktopStorage(app, process.env, 'win32', home), hooks, async () => {})
        : prepareHeadlessStorage({ hooks, validateRestrictedStartup: async () => {} })
      for (let i = 0; i < 2; i++) {
        const lease = await launch()
        try {
          const current = lease.binding.internalDir
          assert.equal(await fs.readFile(path.join(current, 'owned.bin'), 'utf8'), 'owned')
          assert.equal(await fs.exists(owned), false)
          assert.equal(await fs.exists(path.join(current, 'providers.json')), false)
          assert.equal(await fs.exists(path.join(current, 'external.bin')), false)
          assert.equal(await fs.readFile(path.join(shared, 'providers.json'), 'utf8'), original)
          assert.equal(await fs.readFile(path.join(shared, 'external.bin'), 'utf8'), 'external')
          const relocations = JSON.parse(await fs.readFile(path.join(current, 'storage-relocations.json'), 'utf8'))
          assert(!relocations.mappings.some(mapping => mapping.from === shared))
        } finally { await lease.release() }
      }
      installed = false
      const migrated = await launch()
      await migrated.release()
      assert.equal(await fs.exists(shared), false)
      assert.equal(await fs.readFile(path.join(migrated.binding.internalDir, 'external.bin'), 'utf8'), 'external')
      installed = true
      await put(path.join(shared, 'providers.json'), original)
      await assert.rejects(launch(), /Retired storage root/)
      assert.equal(await fs.readFile(path.join(shared, 'providers.json'), 'utf8'), original)
    `)
    expect(result).toEqual({ stdout: '', stderr: '', code: 0 })
  })

  test.each(['unaccepted', 'accepted', 'missing journal'])('headless admission checks the legacy selection receipt: %s', async phase => {
    const result = await startup(`
      const phase = ${JSON.stringify(phase)}
      const { prepareHeadlessStorage } = await import('./src/services/storageStartup.ts')
      const { acquireStorageWriter, completeStorageMigration, executeStorageMigration, readStorageMigrationStatus, selectStartupStorage, storageLocationFile, readStorageLocation } = await import('./src/services/storageMigration.ts')
      const { resolveStorageBinding } = await import('./src/utils/echoFlowConfigRoot.ts')
      const { createHash } = await import('node:crypto')
      const file = storageLocationFile()
      const binding = selectStartupStorage(resolveStorageBinding(), file)
      const directory = path.join(home, 'legacy-profile')
      const name = 'app-mode.json'
      const pointer = path.join(directory, name)
      const bytes = JSON.stringify({ mode: 'portable', portable_dir: root })
      await put(pointer, bytes)
      const stat = await fs.lstat(pointer, { bigint: true })
      const hooks = { platform: 'linux', assertQuiescent: async () => {} }
      const imported = await executeStorageMigration({
        binding, hooks, legacySelection: { directory, name },
        sources: [{ directory, markerRoot: directory, layout: 'legacy-controls', controls: {
          [name]: { digest: createHash('sha256').update(bytes).digest('hex'), dev: String(stat.dev), ino: String(stat.ino) },
        } }],
      })
      if (imported.state !== 'validation-required') throw new Error(JSON.stringify(imported))
      if (phase !== 'unaccepted') {
        const pending = await completeStorageMigration(binding, imported.id, {
          ...hooks, cleanupResources: async () => { throw new Error('fixture interrupted accepted cleanup') },
        })
        if (pending.state !== 'cleanup-pending' || readStorageLocation(file) !== root || await fs.exists(pointer)) throw new Error(JSON.stringify(pending))
        if (phase === 'missing journal') await fs.rm(path.join(binding.internalDir, 'migrations', imported.id), { recursive: true })
        delete process.env.CLAUDE_CONFIG_DIR
      }
      const options = { hooks, validateRestrictedStartup: async () => { throw new Error('Headless startup must not validate a desktop selection') } }
      let failure
      try {
        const lease = await prepareHeadlessStorage(options)
        if (lease.binding.root !== root) throw new Error('Registered root was not selected')
        await lease.release()
      } catch (error) { failure = String(error) }
      if (phase === 'accepted') {
        if (failure || (await readStorageMigrationStatus(binding))?.state !== 'ready') throw new Error('Accepted migration was not completed: ' + failure)
      } else if (phase === 'missing journal') {
        if (!failure?.includes('Missing active storage transaction')) throw new Error('Invalid selection was admitted: ' + failure)
        try {
          const lease = await acquireStorageWriter(binding)
          await lease.release()
          throw new Error('Invalid selection was admitted by the writer lease')
        } catch (error) {
          if (!String(error).includes('Missing active storage transaction')) throw error
        }
      } else {
        if (!failure?.includes('open the EchoFlow AgentMates desktop app')) throw new Error('Unexpected admission result: ' + failure)
        if (readStorageLocation(file) || await fs.readFile(pointer, 'utf8') !== bytes) throw new Error('Pending legacy selection changed')
      }
    `)
    expect(result).toEqual({ stdout: '', stderr: '', code: 0 })
  })

  describe('accepted cleanup', () => {
    let recover: ReturnType<typeof createStartup>

    beforeEach(async () => {
      recover = createStartup()
      expect(await recover(pendingAcceptedMigration)).toEqual({ stdout: '', stderr: '', code: 0 })
    })

    test.each(['none', 'owned', 'unowned'])('cold recovery rediscovers sources after accepted cleanup: %s', async variant => {
      const result = await recover(`
        const variant = ${JSON.stringify(variant)}
        const retired = path.join(home, '.claude/cc-haha')
        const appeared = path.join(process.env.XDG_CONFIG_HOME, 'claude-code-desktop')
        let injected = false
        onInventory = async () => {
          if (injected || variant === 'none') return
          injected = true
          if (variant === 'owned') await put(path.join(appeared, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
          await put(path.join(appeared, 'projects/new.jsonl'), 'new source')
        }
        let failure
        try { await initializeProcessStorage() } catch (error) { failure = String(error) }
        if (variant === 'unowned') {
          if (!failure?.includes('Unproven or future storage ownership')) throw new Error('Unexpected admission result: ' + failure)
          if (await fs.readFile(path.join(appeared, 'projects/new.jsonl'), 'utf8') !== 'new source') throw new Error('Unknown owner changed')
        } else {
          if (failure) throw new Error(failure)
          if (variant === 'owned' && await fs.readFile(path.join(root, 'projects/new.jsonl'), 'utf8') !== 'new source') throw new Error('New source not discovered')
          if (await fs.stat(appeared).catch(error => { if (error.code === 'ENOENT') return null; throw error })) throw new Error('New owned source retained')
          await releaseProcessStorage()
        }
        if (await fs.stat(retired).catch(error => { if (error.code === 'ENOENT') return null; throw error })) throw new Error('Accepted source not retired')
        if (await fs.readFile(path.join(root, 'echoflow-code/opaque.bin'), 'utf8') !== 'accepted bytes') throw new Error('Accepted target changed')
        const transactions = path.join(root, 'echoflow-code/migrations')
        const ids = (await fs.readdir(transactions)).filter(name => /^[a-f0-9-]{36}$/.test(name))
        if (ids.length !== (variant === 'owned' ? 2 : 1)) throw new Error('Unexpected reimport transaction')
        const writers = await fs.readdir(path.join(transactions, 'writers')).catch(error => { if (error.code === 'ENOENT') return []; throw error })
        if (writers.length) throw new Error('Writer leaked or unowned source admitted')
        console.log('protected')
      `)
      expect(result.stderr).toBe('')
      expect(result.code).toBe(0)
      expect(result.stdout.trim()).toBe('protected')
    })
  })

  test('cold ready startup still blocks a recreated retired source', async () => {
    const result = await startup(`
      let failure
      try { await initializeProcessStorage() } catch (error) { failure = String(error) }
      if (!failure?.includes('Retired storage root')) throw new Error('Unexpected admission result: ' + failure)
      if (await fs.readFile(path.join(home, '.claude/cc-haha/opaque.bin'), 'utf8') !== 'fork bytes') throw new Error('Fork changed')
      if (await fs.readFile(path.join(root, 'echoflow-code/opaque.bin'), 'utf8') !== 'accepted bytes') throw new Error('Accepted target changed')
      const writers = await fs.readdir(path.join(root, 'echoflow-code/migrations/writers')).catch(error => { if (error.code === 'ENOENT') return []; throw error })
      if (writers.length) throw new Error('Fork admitted a writer')
      console.log('protected')
    `, pendingAcceptedMigration + `
      const { recoverStorageMigration } = await import('./src/services/storageMigration.ts')
      const ready = await recoverStorageMigration(binding, { assertQuiescent: async () => {}, platform: 'linux' })
      if (ready.state !== 'ready') throw new Error(JSON.stringify(ready))
      await put(original, 'fork bytes')
      await put(path.join(retired, 'providers.json'), JSON.stringify(providers))
    `)
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe('protected')
  })

  test.each(['live-owner', 'future-database', 'native-profile'])('does not accept or clean a migration without consumer admission: %s', async variant => {
    const result = await startup(`
      const variant = ${JSON.stringify(variant)}
      const internal = path.join(root, 'echoflow-code')
      await put(path.join(root, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
      const original = path.join(internal, 'index-v1.sqlite')
      const source = openLocalIndexDatabase({ path: original })
      source.write(sql => {
        sql.run('INSERT INTO schema_meta (key, value) VALUES (?, ?)', 'protected', 'retained')
        if (variant === 'future-database') sql.exec('PRAGMA user_version = 999')
      })
      source.close()
      const before = await fs.readFile(original)
      if (variant === 'live-owner') inventoryError = 'fixture owner remains active'
      if (variant === 'native-profile') await put(path.join(root, 'Local Storage/saved.bin'), 'native saved bytes')
      let failure
      try { await initializeProcessStorage() } catch (error) { failure = String(error) }
      const expected = variant === 'live-owner' ? 'fixture owner remains active' : variant === 'future-database' ? 'Unsupported local index' : 'restricted native desktop validation'
      if (!failure?.includes(expected)) throw new Error('Unexpected admission result: ' + failure)
      if (!before.equals(await fs.readFile(original))) throw new Error('Unaccepted source changed')
      const writers = await fs.readdir(path.join(internal, 'migrations/writers')).catch(error => { if (error.code === 'ENOENT') return []; throw error })
      if (writers.length) throw new Error('Unvalidated business writer was admitted')
      console.log('protected')
    `)
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe('protected')
  })

  test('initializes real consumers from both historical namespaces before leasing a writer', async () => {
    const result = await startup(`
      const shared = path.join(home, '.claude')
      const old = path.join(shared, 'cc-haha')
      const sibling = path.join(shared, 'echoflow-code')
      await put(path.join(shared, 'settings.json'), '{"unrelated":"preserved"}\\n')
      await put(path.join(old, 'providers.json'), JSON.stringify(providers))
      await put(path.join(sibling, 'opaque.bin'), 'unknown owned bytes')
      const source = openLocalIndexDatabase({ path: path.join(sibling, 'index-v1.sqlite') })
      source.write(sql => sql.run('INSERT INTO schema_meta (key, value) VALUES (?, ?)', 'headless-migration', 'preserved'))
      source.close()
      await initializeProcessStorage()
      const current = JSON.parse(await fs.readFile(path.join(root, 'echoflow-code/providers.json'), 'utf8'))
      if (current.schemaVersion <= 1 || current.providers[0].apiKey !== 'fake-key' || !current.extension.preserve) throw new Error('Provider upgrade lost data')
      const consumer = openLocalIndexDatabase()
      try {
        const row = consumer.read(sql => sql.get('SELECT value FROM schema_meta WHERE key = ?', 'headless-migration'))
        if (row?.value !== 'preserved') throw new Error('Default DB consumer cannot read migrated data')
      } finally { consumer.close() }
      if (await fs.readFile(path.join(root, 'echoflow-code/opaque.bin'), 'utf8') !== 'unknown owned bytes') throw new Error('Unknown owned data lost')
      if (await fs.readFile(path.join(shared, 'settings.json'), 'utf8') !== '{"unrelated":"preserved"}\\n') throw new Error('Shared state changed')
      if ((await fs.readdir(shared)).join(',') !== 'settings.json') throw new Error('Retired namespaces retained')
      await releaseProcessStorage()
      console.log('ready')
    `)
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe('ready')
  })

  test('headless startup adopts only proven shared desktop state and preserves raw bytes and unrelated settings', async () => {
    const result = await startup(`
      const shared = path.join(home, '.claude')
      const state = {
        'window-state.json': '{ "x":0,"y":0,"width":1280,"height":820,"maximized":false,"future":[1,2] }\\n',
        'terminal-config.json': '{ "bash_path": null, "future": {"keep":true} }\\n',
        'appearance-state.json': '{ "isDark":true,"followSystem":false,"background":"#201D17","lightBackground":"#FFFFFF","future":7 }\\n',
      }
      for (const [name, bytes] of Object.entries(state)) await put(path.join(shared, name), bytes)
      await put(path.join(shared, 'settings.json'), '{"unrelated":"preserved"}\\n')
      await initializeProcessStorage()
      for (const [name, bytes] of Object.entries(state)) {
        if (await fs.readFile(path.join(root, name), 'utf8') !== bytes) throw new Error('State bytes changed: ' + name)
        if (await fs.stat(path.join(shared, name)).catch(() => null)) throw new Error('Legacy state not retired: ' + name)
      }
      if ((await fs.readdir(shared)).join(',') !== 'settings.json') throw new Error('Shared parent was claimed')
      if (await fs.readFile(path.join(shared, 'settings.json'), 'utf8') !== '{"unrelated":"preserved"}\\n') throw new Error('Shared settings changed')
      const relocations = JSON.parse(await fs.readFile(path.join(root, 'echoflow-code/storage-relocations.json'), 'utf8'))
      if (relocations.mappings.length) throw new Error('Shared parent became an attachment relocation')
      await releaseProcessStorage()
      console.log('ready')
    `)
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe('ready')
  })

  test('headless startup refuses an unproven shared desktop state before leasing a writer', async () => {
    const result = await startup(`
      const file = path.join(home, '.claude/window-state.json')
      const bytes = '{"foreign":true}\\n'
      await put(file, bytes)
      let failure
      try { await initializeProcessStorage() } catch (error) { failure = String(error) }
      if (!failure?.includes('Unproven legacy desktop state')) throw new Error('Unexpected admission result: ' + failure)
      if (await fs.readFile(file, 'utf8') !== bytes) throw new Error('Unproven state changed')
      const writers = await fs.readdir(path.join(root, 'echoflow-code/migrations/writers')).catch(error => { if (error.code === 'ENOENT') return []; throw error })
      if (writers.length) throw new Error('Unproven state admitted a writer')
      console.log('protected')
    `)
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe('protected')
  })

  test('a shared desktop state recreated after acceptance blocks headless startup without resurrecting it', async () => {
    const result = await startup(`
      let failure
      try { await initializeProcessStorage() } catch (error) { failure = String(error) }
      if (!failure?.includes('Retired legacy file')) throw new Error('Unexpected admission result: ' + failure)
      if (await fs.readFile(path.join(home, '.claude/terminal-config.json'), 'utf8') !== '{"bash_path":"fork"}') throw new Error('Fork changed')
      if (await fs.readFile(path.join(root, 'terminal-config.json'), 'utf8') !== '{"bash_path":null}') throw new Error('Accepted state changed')
      console.log('protected')
    `, `
      const file = path.join(home, '.claude/terminal-config.json')
      await put(file, '{"bash_path":null}')
      await initializeProcessStorage()
      await releaseProcessStorage()
      await put(file, '{"bash_path":"fork"}')
    `)
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe('protected')
  })

  test('upgrades an already selected root without recursively claiming its active internal directory', async () => {
    const result = await startup(`
      const internal = path.join(root, 'echoflow-code')
      await put(path.join(root, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
      await put(path.join(internal, 'opaque.bin'), 'keep active bytes')
      const source = openLocalIndexDatabase({ path: path.join(internal, 'index-v1.sqlite') })
      source.write(sql => sql.run('INSERT INTO schema_meta (key, value) VALUES (?, ?)', 'headless-flat', 'preserved'))
      source.close()
      await initializeProcessStorage()
      const consumer = openLocalIndexDatabase()
      try {
        const row = consumer.read(sql => sql.get('SELECT value FROM schema_meta WHERE key = ?', 'headless-flat'))
        if (row?.value !== 'preserved') throw new Error('Flat DB not consumed from canonical path')
      } finally { consumer.close() }
      if (await fs.readFile(path.join(internal, 'opaque.bin'), 'utf8') !== 'keep active bytes') throw new Error('Active directory changed')
      if (await fs.stat(path.join(internal, 'index-v1.sqlite')).catch(() => null)) throw new Error('Flat DB not retired')
      await releaseProcessStorage()
      console.log('ready')
    `)
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe('ready')
  })
})
