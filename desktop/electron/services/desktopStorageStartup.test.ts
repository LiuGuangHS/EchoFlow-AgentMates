// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildEchoFlowOwnershipMarker, resolveStorageBinding } from '../../../src/utils/echoFlowConfigRoot'
import { PRODUCT_IDENTITY } from '../../../src/utils/productIdentity.generated'
import { LEGACY_INTERNAL_DIRNAMES, LEGACY_SESSION_PARTITIONS } from '../../../src/shared/brandCompatibility'
import { acquireStorageWriter, armStorageHandoff, completeStorageMigration, executeStorageMigration, legacyStorageArchive, migrationManifest, prepareStorageHandoff, prepareStorageMigration, readStorageLocation, readStorageMigrationStatus, selectStartupStorage, storageLocationFile, type StorageMigrationHooks } from '../../../src/services/storageMigration'
import { desktopStorageIdentity, desktopStorageRelaunchArgs, discoverDesktopStorage, initializeDesktopStorage, type DesktopStorageLaunch } from './desktopStorageStartup'
import { desktopMoveRelaunchArgs } from './desktopStorageMove'
import { installXdgPaths } from './fixtures/xdgPaths'

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

function fixture() {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'desktop-storage-startup-')))
  directories.push(home)
  const env: NodeJS.ProcessEnv = {
    HOME: home, USERPROFILE: home,
    XDG_DATA_HOME: path.join(home, 'data'), XDG_CONFIG_HOME: path.join(home, 'config'),
    APPDATA: path.join(home, 'Roaming'), LOCALAPPDATA: path.join(home, 'Local'),
  }
  const userData = path.join(home, 'old-profile')
  const switches: Record<string, string> = {}
  const app = {
    getPath(name: 'home' | 'exe' | 'userData') {
      return name === 'home' ? home : name === 'exe' ? path.join(home, 'install', 'echoflow') : userData
    },
    commandLine: { hasSwitch: (name: string) => name in switches, getSwitchValue: (name: string) => switches[name] ?? '' },
  }
  const put = (directory: string, name: string, bytes: string) => {
    mkdirSync(path.dirname(path.join(directory, name)), { recursive: true })
    writeFileSync(path.join(directory, name), bytes)
  }
  const owned = (directory: string, files: Record<string, string>) => {
    put(directory, 'app.json', JSON.stringify(buildEchoFlowOwnershipMarker()))
    for (const [name, bytes] of Object.entries(files)) put(directory, name, bytes)
    return { directory, markerRoot: directory }
  }
  const discover = () => discoverDesktopStorage(app, env, 'linux', home)
  const binding = resolveStorageBinding({ env: {}, roots: [path.join(home, 'selected')] })
  const launch: DesktopStorageLaunch = { binding, sources: [], issues: [] }
  // Only these temporary fixtures exist; no desktop, adapter or provider is started.
  const hooks: StorageMigrationHooks = { assertQuiescent: vi.fn(async () => {}), platform: 'linux' }
  return { home, env, userData, switches, app, put, owned, discover, launch, hooks }
}

const roamingNames = [PRODUCT_IDENTITY.legacyDesktopPackageNames[0], PRODUCT_IDENTITY.storageName]

function previousWindowsProfiles(roamingName: string = PRODUCT_IDENTITY.legacyDesktopPackageNames[0]) {
  const f = fixture()
  const local = path.join(f.env.LOCALAPPDATA!, PRODUCT_IDENTITY.storageName)
  const roaming = path.join(f.env.APPDATA!, roamingName)
  const sentinel = path.join(PRODUCT_IDENTITY.configDir, 'previous-version.json')
  function seed(directory: string, root: string) {
    const unknown = { root, nested: { retain: true, values: [0, false, '中文', null] } }
    const marker = JSON.stringify({ owner: PRODUCT_IDENTITY.storageName, appId: 'com.echoflow.code.desktop', schemaVersion: 1, previousVersion: '0.7.7', unknown })
    const bytes = JSON.stringify({ version: '0.7.7', unknown })
    f.put(directory, 'app.json', marker)
    f.put(directory, sentinel, bytes)
    return { marker, bytes, unknown }
  }
  const original = seed(local, 'Local')
  const retained = seed(roaming, 'Roaming')
  const discover = () => discoverDesktopStorage(f.app, f.env, 'win32', f.home)
  return { ...f, local, roaming, original, retained, discover, sentinel }
}

async function withLocalAppData(directory: string, run: () => Promise<void>) {
  const previous = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = directory
  try {
    await run()
  } finally {
    if (previous === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = previous
  }
}

describe('desktop cold storage discovery', () => {
  it.each(roamingNames)('opens v0.7.7 Local with only Chromium cache in Windows Roaming %s', async name => {
    const { app, env, home, put, hooks } = fixture()
    const local = path.join(env.LOCALAPPDATA!, PRODUCT_IDENTITY.storageName)
    const roaming = path.join(env.APPDATA!, name)
    put(local, 'app.json', JSON.stringify({ owner: PRODUCT_IDENTITY.storageName, appId: 'com.echoflow.code.desktop', schemaVersion: 1, keep: 42 }))
    put(local, 'settings.json', '{"custom":true}')
    put(roaming, 'Cache/data_0', 'cache')
    const discover = () => discoverDesktopStorage(app, env, 'win32', home)
    await withLocalAppData(env.LOCALAPPDATA!, async () => {
      const windows = { ...hooks, platform: 'win32' as const }
      const lease = await initializeDesktopStorage(discover(), windows, async () => {})
      try { expect(lease.binding.root).toBe(local) }
      finally { await lease.release() }
      expect(JSON.parse(readFileSync(path.join(local, 'app.json'), 'utf8'))).toEqual({ ...buildEchoFlowOwnershipMarker(), keep: 42 })
      expect(readFileSync(path.join(local, 'settings.json'), 'utf8')).toBe('{"custom":true}')
      expect(readFileSync(path.join(roaming, 'Cache/data_0'), 'utf8')).toBe('cache')
      expect(readdirSync(roaming)).toEqual(['Cache'])
      const restart = discover()
      expect(restart.sources).toEqual([])
      put(roaming, 'Cache/unknown', 'keep')
      await expect(initializeDesktopStorage(restart, windows, async () => {})).rejects.toThrow('Unproven or future storage ownership')
    })
  })

  it('keeps the markerless Windows browser profile in place across adoption and relaunch', async () => {
    const { app, env, home, put } = fixture()
    const local = path.join(env.LOCALAPPDATA!, PRODUCT_IDENTITY.storageName)
    const browser = path.join(env.APPDATA!, PRODUCT_IDENTITY.legacyDesktopPackageNames[0])
    const marker = { owner: PRODUCT_IDENTITY.storageName, appId: 'com.echoflow.code.desktop', schemaVersion: 1, keep: 42 }
    put(local, 'app.json', JSON.stringify(marker))
    put(local, 'projects/sample.jsonl', 'saved')
    put(home, '.claude/window-state.json', '{"x":0,"y":0,"width":1200,"height":800,"maximized":true}')
    put(home, '.claude/cc-haha/diagnostics/electron-host.log', 'saved')
    const files = ['Local State', 'Preferences', '.updaterId', 'Local Storage/leveldb/000001.log', 'Partitions/login/keep', 'DIPS-wal', 'en-US-10-1.bdic']
    for (const name of files) put(browser, name, name)
    const discover = () => discoverDesktopStorage(app, env, 'win32', home)
    await withLocalAppData(env.LOCALAPPDATA!, async () => {
      const unexpected = async () => { throw new Error('browser state must not be merged') }
      for (let attempt = 0; attempt < 2; attempt++) {
        const launch = discover()
        expect(launch.binding.root).toBe(local)
        expect(launch.sources).toEqual([])
        const lease = await initializeDesktopStorage(launch, { platform: 'win32', assertQuiescent: unexpected }, unexpected)
        await lease.release()
        expect(JSON.parse(readFileSync(path.join(local, 'app.json'), 'utf8'))).toEqual({ ...buildEchoFlowOwnershipMarker(), keep: 42 })
        expect(readFileSync(path.join(local, 'projects/sample.jsonl'), 'utf8')).toBe('saved')
        for (const name of files) expect(readFileSync(path.join(browser, name), 'utf8')).toBe(name)
        expect(existsSync(path.join(browser, 'app.json'))).toBe(false)
      }
      for (const name of ['app.json', 'settings.json', 'projects/other', 'custom.bin', 'data-migration-v1.json']) {
        put(browser, name, '{}')
        expect(discover().sources.map(source => source.directory)).toContain(browser)
        rmSync(path.join(browser, name.split('/')[0]!), { recursive: true })
      }
      put(browser, 'app-mode.json', JSON.stringify({ mode: 'portable', portable_dir: path.join(home, 'external') }))
      env.CLAUDE_CONFIG_DIR = local
      expect(discover).toThrow('Conflicting storage root selections')
    })
  })

  it.each(roamingNames)('admits the v0.7.7 Windows dual profile twice and retains Roaming %s and shared host data in place', async name => {
    const f = previousWindowsProfiles(name)
    const shared = path.join(f.home, '.claude')
    const oldInternal = path.join(shared, LEGACY_INTERNAL_DIRNAMES[0])
    f.put(shared, 'settings.json', '{"other":true}')
    const windowState = '{"x":1,"y":2,"width":900,"height":600,"maximized":false}'
    f.put(shared, 'window-state.json', windowState)
    f.put(oldInternal, 'diagnostics/electron-host.log', 'old log')
    f.put(oldInternal, 'db/index-v1.sqlite', 'old index')
    const unexpected = async () => { throw new Error('unexpected migration') }
    let firstMarker: string | undefined
    await withLocalAppData(f.env.LOCALAPPDATA!, async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const launch = f.discover()
        expect(launch.binding.root).toBe(f.local)
        const lease = await initializeDesktopStorage(launch, { platform: 'win32', assertQuiescent: unexpected }, unexpected)
        try { expect(lease.binding.root).toBe(f.local) }
        finally { await lease.release() }
        expect(launch.sources).toEqual([])
        const marker = readFileSync(path.join(f.local, 'app.json'), 'utf8')
        expect(JSON.parse(marker)).toEqual({ ...buildEchoFlowOwnershipMarker(), previousVersion: '0.7.7', unknown: f.original.unknown })
        firstMarker ??= marker
        expect(marker).toBe(firstMarker)
        expect(readFileSync(path.join(f.local, f.sentinel), 'utf8')).toBe(f.original.bytes)
        expect(readFileSync(path.join(f.roaming, f.sentinel), 'utf8')).toBe(f.retained.bytes)
        expect(readFileSync(path.join(f.roaming, 'app.json'), 'utf8')).toBe(f.retained.marker)
        expect(readdirSync(f.roaming).sort()).toEqual(['app.json', PRODUCT_IDENTITY.configDir])
        expect(readdirSync(path.join(f.roaming, PRODUCT_IDENTITY.configDir))).toEqual(['previous-version.json'])
        expect(readFileSync(path.join(oldInternal, 'diagnostics/electron-host.log'), 'utf8')).toBe('old log')
        expect(readFileSync(path.join(oldInternal, 'db/index-v1.sqlite'), 'utf8')).toBe('old index')
        expect(readFileSync(path.join(shared, 'settings.json'), 'utf8')).toBe('{"other":true}')
        expect(readFileSync(path.join(shared, 'window-state.json'), 'utf8')).toBe(windowState)
        for (const parent of [f.env.LOCALAPPDATA!, f.env.APPDATA!]) expect(existsSync(path.join(parent, PRODUCT_IDENTITY.name))).toBe(false)
      }
    })
  })

  it.each(roamingNames)('keeps v0.7.7 Roaming %s controls visible to portable selection and journal inspection', async name => {
    const f = previousWindowsProfiles(name)
    f.env.CLAUDE_CONFIG_DIR = f.local
    f.put(f.roaming, 'app-mode.json', JSON.stringify({ mode: 'portable', portable_dir: path.join(f.home, 'other') }))
    expect(f.discover).toThrow('Conflicting storage root selections')
    f.put(f.roaming, 'data-migration-v1.json', '{"version":99}')
    await expect(initializeDesktopStorage(f.discover(), f.hooks, async () => {})).rejects.toThrow('Unsupported migration recovery record')
    expect(readFileSync(path.join(f.local, 'app.json'), 'utf8')).toBe(f.original.marker)
    expect(readFileSync(path.join(f.roaming, 'data-migration-v1.json'), 'utf8')).toBe('{"version":99}')
  })

  it.each(['projects/example/session.jsonl', 'cc-haha/desktop-ui.json', 'cc-haha/pet-window.json',
    'cc-haha/public-access-devices.json', 'cc-haha/db/scheduled-runs-v1.sqlite', 'cc-haha/db/unknown.sqlite',
    'cc-haha/diagnostics/unknown.json'])('keeps the whole Windows snapshot visible for %s', file => {
    const f = previousWindowsProfiles()
    const shared = path.join(f.home, '.claude')
    const legacy = path.join(shared, LEGACY_INTERNAL_DIRNAMES[0])
    f.put(shared, 'window-state.json', '{"x":0,"y":0,"width":1200,"height":800,"maximized":false}')
    f.put(legacy, 'diagnostics/electron-host.log', 'saved')
    f.put(legacy, 'db/index-v1.sqlite', 'index')
    f.put(legacy, 'db/search-index-v1.sqlite', 'search')
    f.put(shared, file, '{}')
    expect(f.discover().sources).toEqual([
      { directory: legacy, markerRoot: shared, ownership: 'legacy-internal', destination: PRODUCT_IDENTITY.configDir },
      { directory: shared, markerRoot: shared, layout: 'desktop-state' },
    ])
  })

  it('rejects competing Windows Roaming profiles and unrelated storage before adopting Local', async () => {
    const f = previousWindowsProfiles()
    const other = path.join(f.env.APPDATA!, PRODUCT_IDENTITY.storageName)
    f.put(other, 'app.json', f.retained.marker)
    const hooks = { ...f.hooks, platform: 'win32' as const }
    await withLocalAppData(f.env.LOCALAPPDATA!, async () => {
      const conflict = f.discover()
      expect(conflict.sources.map(source => source.directory).sort()).toEqual([f.roaming, other].sort())
      await expect(initializeDesktopStorage(conflict, hooks, async () => {})).rejects.toThrow('Unproven or future storage ownership')
      rmSync(other, { recursive: true })
      const third = path.join(f.env.APPDATA!, PRODUCT_IDENTITY.slug)
      f.put(third, 'settings.json', '{}')
      const unrelated = f.discover()
      expect(unrelated.sources.map(source => source.directory)).toContain(third)
      await expect(initializeDesktopStorage(unrelated, hooks, async () => {})).rejects.toThrow('Unproven or future storage ownership')
      expect(readFileSync(path.join(f.local, 'app.json'), 'utf8')).toBe(f.original.marker)
      expect(readFileSync(path.join(f.roaming, 'app.json'), 'utf8')).toBe(f.retained.marker)
      expect(hooks.assertQuiescent).not.toHaveBeenCalled()
    })
  })

  it('rejects a linked Windows Roaming alias even when both names resolve to one verified profile', () => {
    const f = previousWindowsProfiles()
    symlinkSync(f.roaming, path.join(f.env.APPDATA!, PRODUCT_IDENTITY.storageName), 'junction')
    expect(f.discover).toThrow('Linked or invalid previous Windows profile')
    expect(readFileSync(path.join(f.local, 'app.json'), 'utf8')).toBe(f.original.marker)
    expect(readFileSync(path.join(f.roaming, 'app.json'), 'utf8')).toBe(f.retained.marker)
  })

  it('keeps owned Windows slug profiles in migration alongside a retained v0.7.7 pair', () => {
    const f = previousWindowsProfiles()
    const slug = path.join(f.env.APPDATA!, 'echoflow-code')
    f.owned(slug, { 'Cache/data_0': 'owned' })
    expect(f.discover().sources).toEqual([{ directory: slug, markerRoot: slug }])
  })

  it('limits v0.7.7 retention to verified Local and Roaming profiles', () => {
    const f = previousWindowsProfiles()
    const other = path.join(f.env.LOCALAPPDATA!, PRODUCT_IDENTITY.legacyDesktopPackageNames[0])
    f.put(other, 'app.json', f.retained.marker)
    const sources = () => f.discover().sources.map(source => source.directory)
    expect(sources()).toEqual([other])
    const legacy = path.join(f.home, '.claude', LEGACY_INTERNAL_DIRNAMES[0])
    f.put(legacy, 'providers.json', '{"providers":[],"activeId":null}')
    expect(sources()).toContain(legacy)
    f.env.CLAUDE_CONFIG_DIR = path.join(f.home, 'explicit')
    expect(sources()).toContain(f.roaming)
    delete f.env.CLAUDE_CONFIG_DIR
    f.put(f.roaming, 'app.json', JSON.stringify({ ...JSON.parse(f.retained.marker), schemaVersion: 2 }))
    expect(sources()).toContain(f.roaming)
    f.put(f.roaming, 'app.json', f.retained.marker)
    f.put(f.local, 'app.json', '{"owner":"other"}')
    f.env.CLAUDE_CONFIG_DIR = f.local
    expect(sources()).toContain(f.roaming)
  })

  it('retries a v1 restart into the original Windows Local root without invalidating its manifest', async () => {
    const f = fixture()
    const root = path.join(f.env.LOCALAPPDATA!, PRODUCT_IDENTITY.storageName)
    const unknown = { keep: [false, 0, '中文'] }
    const marker = JSON.stringify({ owner: PRODUCT_IDENTITY.storageName, appId: 'com.echoflow.code.desktop', schemaVersion: 1, unknown })
    f.put(root, 'app.json', marker)
    f.put(root, 'projects/keep.jsonl', 'saved')
    const receipt = JSON.stringify({
      version: 1, status: { id: 'local', stage: 'restarting', sourceDir: path.join(f.home, '.claude'), targetDir: root },
      stagingDir: path.join(root, '.cc-haha-migration-local'), oldMode: null, manifest: await migrationManifest(root),
      credentials: [], createdCredentials: [], future: { keep: true },
    })
    const journal = 'data-migration-v1.json'
    f.put(f.userData, journal, receipt)
    const discover = () => discoverDesktopStorage(f.app, f.env, 'win32', f.home)
    const hooks: StorageMigrationHooks = {
      ...f.hooks, platform: 'win32',
      permissions: { restrictStaging: vi.fn(async () => {}), preflight: vi.fn(async () => {}), preserve: vi.fn(async () => {}) },
    }
    const validate = vi.fn(async () => {})
    await withLocalAppData(f.env.LOCALAPPDATA!, async () => {
      const busy = async () => { throw new Error('writer busy') }
      await expect(initializeDesktopStorage(discover(), { ...hooks, assertQuiescent: busy }, validate)).rejects.toThrow('writer busy')
      expect(readFileSync(path.join(root, 'app.json'), 'utf8')).toBe(marker)
      expect(readFileSync(path.join(f.userData, journal), 'utf8')).toBe(receipt)
      expect(readStorageLocation(storageLocationFile(f.home))).toBeUndefined()
      for (let attempt = 0; attempt < 2; attempt++) {
        const lease = await initializeDesktopStorage(discover(), hooks, validate)
        try { expect(lease.binding.root).toBe(root) }
        finally { await lease.release() }
        expect(JSON.parse(readFileSync(path.join(root, 'app.json'), 'utf8'))).toEqual({ ...buildEchoFlowOwnershipMarker(), unknown })
        expect(readFileSync(path.join(root, 'projects/keep.jsonl'), 'utf8')).toBe('saved')
        expect(readFileSync(path.join(root, legacyStorageArchive(f.userData), journal), 'utf8')).toBe(receipt)
        expect(readStorageLocation(storageLocationFile(f.home))).toBe(root)
        expect(existsSync(path.join(f.userData, journal))).toBe(false)
        expect(existsSync(path.join(f.env.LOCALAPPDATA!, PRODUCT_IDENTITY.name))).toBe(false)
      }
      expect(validate).toHaveBeenCalledOnce()
    })
  })

  it('admits the original v0.7.7 Local profile twice without a Windows migration or a competing root', async () => {
    const { app, env, home, put } = fixture()
    const root = path.join(env.LOCALAPPDATA!, PRODUCT_IDENTITY.storageName)
    const unknown = { nested: [false, 0, null, '中文'] }
    const sentinel = 'echoflow-code/previous-version.json'
    put(root, 'app.json', JSON.stringify({ owner: PRODUCT_IDENTITY.storageName, appId: 'com.echoflow.code.desktop', schemaVersion: 1, unknown }))
    put(root, sentinel, 'unchanged')
    const shared = path.join(home, '.claude')
    const host = {
      'window-state.json': '{"x":-30,"y":10,"width":1280,"height":820,"maximized":false}',
      'appearance-state.json': '{"isDark":true,"followSystem":false,"background":"#201D17","lightBackground":"#FFFFFF"}',
      'terminal-config.json': '{"bash_path":null}',
      'cc-haha/diagnostics/electron-host.log': 'old log',
      'cc-haha/db/index-v1.sqlite': 'index',
      'cc-haha/db/index-v1.sqlite-wal': 'wal',
      'cc-haha/db/index-v1.sqlite-shm': 'shm',
      'cc-haha/db/search-index-v1.sqlite': 'search',
      'cc-haha/db/trace-index-v1.sqlite': 'trace',
    }
    for (const [name, content] of Object.entries(host)) put(shared, name, content)
    const assertQuiescent = vi.fn(async () => { throw new Error('must not start a migration') })
    const validate = vi.fn(async () => { throw new Error('must not require a migration validation') })
    await withLocalAppData(env.LOCALAPPDATA!, async () => {
      for (let launchNumber = 0; launchNumber < 2; launchNumber++) {
        const launch = discoverDesktopStorage(app, env, 'win32', home)
        expect(launch.binding.root).toBe(root)
        expect(launch.sources).toEqual([])
        const lease = await initializeDesktopStorage(launch, { platform: 'win32', assertQuiescent }, validate)
        await lease.release()
        expect(JSON.parse(readFileSync(path.join(root, 'app.json'), 'utf8'))).toEqual({ ...buildEchoFlowOwnershipMarker(), unknown })
        expect(readFileSync(path.join(root, sentinel), 'utf8')).toBe('unchanged')
        for (const [name, content] of Object.entries(host)) expect(readFileSync(path.join(shared, name), 'utf8')).toBe(content)
        expect(existsSync(path.join(env.LOCALAPPDATA!, PRODUCT_IDENTITY.name))).toBe(false)
      }
    })
  })

  it.each(['echoflow-move-source', 'echoflow-move-request', 'echoflow-move-proof', 'user-data-dir'])('rejects a cold request missing %s instead of opening a default profile', missing => {
    const f = fixture()
    Object.assign(f.switches, { 'echoflow-move-source': path.join(f.home, 'source'), 'echoflow-move-request': '11111111-1111-4111-8111-111111111111', 'echoflow-move-proof': 'a'.repeat(64) + ':1:2', 'user-data-dir': path.join(f.home, 'target') })
    delete f.switches[missing]
    expect(f.discover).toThrow(/Incomplete|explicit target/)
    expect(readdirSync(f.home)).toEqual([])
  })

  it('replaces only storage controls in relaunch arguments and preserves unrelated arguments', () => {
    const request = { source: path.resolve('/source'), id: '11111111-1111-4111-8111-111111111111', proof: 'a'.repeat(64) + ':1:2' }
    const target = path.resolve('/target')
    expect(desktopMoveRelaunchArgs(['main.cjs', '--user-data-dir', '/old', '--disk-cache-dir=/old/cache', '--media-cache-dir', '/old/media', '--echoflow-move-source=/prior', '--echoflow-move-request', 'old', '--echoflow-move-proof=old', '--unrelated', 'keep'], target, request)).toEqual(['main.cjs', '--unrelated', 'keep', `--user-data-dir=${target}`, `--echoflow-move-source=${request.source}`, `--echoflow-move-request=${request.id}`, `--echoflow-move-proof=${request.proof}`])
  })

  it.each(['linux', 'darwin', 'win32'] as const)('selects the shared %s default without creating a profile or claiming shared state', platform => {
    const f = fixture()
    const shared = path.join(f.home, '.claude')
    f.put(shared, 'settings.json', '{"otherProduct":true}')
    const launch = discoverDesktopStorage(f.app, f.env, platform, f.home)
    const expected = resolveStorageBinding({ env: f.env, platform, homeDir: f.home })
    expect(launch.binding).toEqual(expected)
    expect(launch.sources).toEqual([])
    expect(launch.issues).toEqual([])
    expect(existsSync(launch.binding.root)).toBe(false)
    expect(readFileSync(path.join(shared, 'settings.json'), 'utf8')).toBe('{"otherProduct":true}')
  })

  it('does not make the admitted default root an override on ordinary restart', () => {
    const f = fixture()
    const launch = f.discover()
    const args = desktopStorageRelaunchArgs(['main.cjs', '--unrelated'], launch)
    expect(args).toEqual(['main.cjs', '--unrelated'])
  })

  it('preserves genuine profile and cache overrides on ordinary restart', () => {
    const f = fixture()
    const root = path.join(f.home, 'selected')
    f.switches['user-data-dir'] = root
    f.switches['disk-cache-dir'] = path.join(root, 'Cache')
    const args = ['main.cjs', `--disk-cache-dir=${f.switches['disk-cache-dir']}`, `--user-data-dir=${root}`, '--unrelated']
    expect(desktopStorageRelaunchArgs(args, f.discover())).toEqual(args)
  })

  describe.skipIf(process.platform !== 'linux')('Linux --user-data-dir', () => {
    let restoreXdg: (() => void) | undefined
    afterEach(() => {
      restoreXdg?.()
      restoreXdg = undefined
    })

    function addPartitions(directory: string) {
      const browser = LEGACY_SESSION_PARTITIONS.workspaceBrowser.slice('persist:'.length)
      for (const name of [browser, 'echoflow-site-login', 'echoflow-dedicated-login']) {
        mkdirSync(path.join(directory, 'Partitions', name), { recursive: true })
      }
    }

    function splitProfile(custom = false) {
      const f = fixture()
      restoreXdg = installXdgPaths(f.env)
      const root = path.join(f.env.XDG_DATA_HOME!, PRODUCT_IDENTITY.configDir)
      const owner = PRODUCT_IDENTITY.legacyDesktopNames[0]
      const profile = custom ? path.join(f.home, 'My Projects 工作区') : path.join(f.env.XDG_CONFIG_HOME!, owner)
      const marker = JSON.stringify({ owner, appId: 'com.echoflow.code.desktop', schemaVersion: 1, extra: 77 })
      f.put(root, 'app.json', marker)
      f.put(root, 'saved.txt', 'product data')
      f.put(profile, 'Preferences', '{"setting":77}')
      addPartitions(profile)
      const getPath = f.app.getPath
      f.app.getPath = name => name === 'userData' && f.switches['user-data-dir'] ? f.switches['user-data-dir'] : getPath(name)
      f.switches['user-data-dir'] = profile
      return { ...f, root, profile, marker }
    }

    it.each(['0.7.7', '0.8.0'])('imports the paired XDG profile with a %s marker and reopens with the original argument', async version => {
      const f = splitProfile()
      const marker = version === '0.7.7' ? f.marker : JSON.stringify({ ...buildEchoFlowOwnershipMarker(), extra: 77 })
      f.put(f.root, 'app.json', marker)
      const launch = f.discover()
      expect(launch.binding.root).toBe(f.root)
      expect(launch.controls?.roots).toEqual([f.root])
      expect(launch.sources).toEqual([{ directory: f.profile, markerRoot: f.profile }])
      expect(readFileSync(path.join(f.root, 'app.json'), 'utf8')).toBe(marker)
      const validate = vi.fn(async () => {
        expect(readFileSync(path.join(f.profile, 'Preferences'), 'utf8')).toBe('{"setting":77}')
        expect(readFileSync(path.join(f.root, 'Preferences'), 'utf8')).toBe('{"setting":77}')
      })
      const first = await initializeDesktopStorage(structuredClone(launch), f.hooks, validate)
      await first.release()
      expect(first.binding.selection).toBe('explicit')
      expect(validate).toHaveBeenCalledWith(first.binding, { pairedLinuxProfile: f.profile })
      expect(existsSync(f.profile)).toBe(false)
      expect(JSON.parse(readFileSync(path.join(f.root, 'app.json'), 'utf8'))).toEqual({ ...buildEchoFlowOwnershipMarker(), extra: 77 })
      const restart = f.discover()
      expect(restart.discovery?.pairedLinuxProfile).toBeUndefined()
      const second = await initializeDesktopStorage(restart, f.hooks, validate)
      try {
        expect(second.binding.root).toBe(f.root)
        expect(readFileSync(path.join(f.root, 'saved.txt'), 'utf8')).toBe('product data')
        expect(validate).toHaveBeenCalledOnce()
      } finally { await second.release() }
    })

    it.each(['missing partition', 'newer marker', 'marked profile', 'second profile', 'environment', 'cache'])('preserves the explicit root with %s', kind => {
      const f = splitProfile()
      if (kind === 'missing partition') rmSync(path.join(f.profile, 'Partitions', 'echoflow-site-login'), { recursive: true })
      if (kind === 'newer marker') f.put(f.root, 'app.json', JSON.stringify({ ...buildEchoFlowOwnershipMarker(), schemaVersion: 2 }))
      if (kind === 'marked profile') f.owned(f.profile, {})
      if (kind === 'second profile') f.owned(path.join(f.env.XDG_CONFIG_HOME!, 'echoflow-code'), {})
      if (kind === 'environment') f.env.CLAUDE_CONFIG_DIR = f.profile
      if (kind === 'cache') f.switches['disk-cache-dir'] = path.join(f.profile, 'Cache')
      const launch = f.discover()
      expect(launch.binding.root).toBe(f.profile)
      expect(launch.discovery?.pairedLinuxProfile).toBeUndefined()
      expect(readFileSync(path.join(f.profile, 'Preferences'), 'utf8')).toBe('{"setting":77}')
      expect(existsSync(path.join(f.root, 'Preferences'))).toBe(false)
    })

    it('retains both copies when the paired profiles have conflicting Preferences', async () => {
      const f = splitProfile()
      f.put(f.root, 'Preferences', '{"setting":80}')
      const validate = vi.fn(async () => {})
      await expect(initializeDesktopStorage(f.discover(), f.hooks, validate)).rejects.toThrow('Conflicting storage entity (originals retained): Preferences')
      expect(validate).not.toHaveBeenCalled()
      expect(readFileSync(path.join(f.profile, 'Preferences'), 'utf8')).toBe('{"setting":77}')
      expect(readFileSync(path.join(f.root, 'Preferences'), 'utf8')).toBe('{"setting":80}')
    })

    it.each(['missing target partitions', 'recreated profile'])('ignores relocation metadata with %s', kind => {
      const f = splitProfile()
      rmSync(f.profile, { recursive: true })
      if (kind === 'recreated profile') {
        addPartitions(f.root)
        f.put(f.profile, 'Preferences', 'new profile')
      }
      f.put(f.root, 'echoflow-code/storage-relocations.json', JSON.stringify({
        version: 2, previousRoots: [f.profile], mappings: [{ from: f.profile, to: '.' }],
      }))
      expect(f.discover().binding.root).toBe(f.profile)
      if (kind === 'recreated profile') expect(readFileSync(path.join(f.profile, 'Preferences'), 'utf8')).toBe('new profile')
      else expect(existsSync(f.profile)).toBe(false)
    })

    it('keeps an arbitrary unmarked profile intact even with all three product partitions', async () => {
      const f = splitProfile(true)
      f.put(f.profile, 'unrelated.txt', 'private')
      const launch = f.discover()
      expect(launch.binding.root).toBe(f.profile)
      await expect(initializeDesktopStorage(launch, f.hooks, async () => {})).rejects.toThrow(`Unproven or future storage ownership: ${f.profile}`)
      expect(readFileSync(path.join(f.root, 'app.json'), 'utf8')).toBe(f.marker)
      delete f.switches['user-data-dir']
      const lease = await initializeDesktopStorage(f.discover(), f.hooks, async () => {})
      try {
        expect(lease.binding.root).toBe(f.root)
        expect(existsSync(path.join(f.profile, 'app.json'))).toBe(false)
        expect(readFileSync(path.join(f.profile, 'Preferences'), 'utf8')).toBe('{"setting":77}')
        expect(readFileSync(path.join(f.profile, 'unrelated.txt'), 'utf8')).toBe('private')
        expect(existsSync(path.join(f.root, 'Preferences'))).toBe(false)
      } finally { await lease.release() }
    })
  })

  it('collects both historical profiles even when the target already has data', () => {
    const f = fixture()
    const target = resolveStorageBinding({ env: f.env, platform: 'linux', homeDir: f.home }).root
    const second = path.join(f.env.XDG_CONFIG_HOME!, 'claude-code-desktop')
    f.owned(target, { 'projects/current.jsonl': 'current' })
    f.owned(f.userData, { 'Local Storage/leveldb/000001.log': 'first' })
    f.owned(second, { 'projects/second.jsonl': 'second' })
    const launch = f.discover()
    expect(launch.binding.root).toBe(target)
    expect(launch.sources.map(source => source.directory).sort()).toEqual([f.userData, second].sort())
    expect(readFileSync(path.join(f.userData, 'Local Storage/leveldb/000001.log'), 'utf8')).toBe('first')
  })

  it('accepts physical aliases of the same complete root, including missing final components', () => {
    const f = fixture()
    const actual = path.join(f.home, 'actual')
    const alias = path.join(f.home, 'alias')
    mkdirSync(actual)
    symlinkSync(actual, alias, 'junction')
    f.env.CLAUDE_CONFIG_DIR = path.join(alias, 'new-root')
    f.switches['user-data-dir'] = path.join(actual, 'new-root')
    expect(f.discover().binding.root).toBe(path.join(actual, 'new-root'))
    expect(existsSync(path.join(actual, 'new-root'))).toBe(false)
  })

  it('rejects conflicting environment, Chromium and portable selections without changing their bytes', () => {
    const f = fixture()
    f.env.CLAUDE_CONFIG_DIR = path.join(f.home, 'environment-root')
    f.switches['user-data-dir'] = path.join(f.home, 'chromium-root')
    expect(f.discover).toThrow('Conflicting storage root selections')
    delete f.switches['user-data-dir']
    const pointer = '{"mode":"portable","portable_dir":' + JSON.stringify(path.join(f.home, 'portable-root')) + ',"future":1}'
    f.put(f.userData, 'app-mode.json', pointer)
    expect(f.discover).toThrow('Conflicting storage root selections')
    expect(readFileSync(path.join(f.userData, 'app-mode.json'), 'utf8')).toBe(pointer)
    expect(existsSync(f.env.CLAUDE_CONFIG_DIR)).toBe(false)
  })

  it('protects the active directory from stale discovery, explicit overrides and unrelated cold moves', async () => {
    const f = fixture()
    const stale = f.discover()
    const active = path.join(f.home, 'portable-root')
    f.put(f.userData, 'app-mode.json', JSON.stringify({ mode: 'portable', portable_dir: active }))
    const lease = await initializeDesktopStorage(f.discover(), f.hooks, async () => {})
    await lease.release()

    const validate = vi.fn(async () => {})
    await expect(initializeDesktopStorage(stale, f.hooks, validate)).rejects.toThrow('Active storage directory conflicts with startup discovery; restart with the active directory')
    expect(existsSync(stale.binding.root)).toBe(false)
    f.switches['user-data-dir'] = f.launch.binding.root
    expect(f.discover).toThrow('Explicit storage root conflicts with the active storage directory')
    expect(existsSync(f.launch.binding.root)).toBe(false)

    const source = f.owned(path.join(f.home, 'other-root'), { 'saved.txt': 'original' })
    const plan = await prepareStorageMigration({ binding: f.launch.binding, sources: [source] })
    const move = await armStorageHandoff(await prepareStorageHandoff(plan), crypto.randomUUID(), { desktop: true })
    Object.assign(f.switches, { 'echoflow-move-source': move.source, 'echoflow-move-request': move.id, 'echoflow-move-proof': move.proof })
    await expect(initializeDesktopStorage(f.discover(), f.hooks, validate)).rejects.toThrow('Active storage location conflicts with this cold move')
    expect(validate).not.toHaveBeenCalled()
    expect(readStorageLocation(storageLocationFile(f.home))).toBe(active)
    expect(readFileSync(path.join(source.directory, 'saved.txt'), 'utf8')).toBe('original')
    expect(readdirSync(f.launch.binding.root)).toEqual([])
  })

  it('retains the legacy custom root after consuming a UTF-16LE app-mode pointer', async () => {
    const f = fixture()
    const selected = path.join(f.home, 'portable-目录')
    const pointer = Buffer.from('\uFEFF' + JSON.stringify({ mode: 'portable', portable_dir: selected }), 'utf16le')
    mkdirSync(f.userData, { recursive: true })
    writeFileSync(path.join(f.userData, 'app-mode.json'), pointer)
    const startup = await initializeDesktopStorage(f.discover(), f.hooks, async () => {})
    try {
      expect(startup.binding.root).toBe(selected)
      expect(readFileSync(path.join(selected, legacyStorageArchive(f.userData), 'app-mode.json'))).toEqual(pointer)
    } finally { await startup.release() }
  })

  it('retains the legacy custom root after consuming the app-mode pointer', async () => {
    const f = fixture()
    const selected = path.join(f.home, 'portable-root')
    f.put(f.userData, 'app-mode.json', JSON.stringify({ mode: 'portable', portable_dir: selected }))
    const startup = await initializeDesktopStorage(f.discover(), f.hooks, async () => {})
    try { expect(startup.binding.root).toBe(selected) }
    finally { await startup.release() }
    expect(existsSync(path.join(f.userData, 'app-mode.json'))).toBe(false)
    const defaultBinding = resolveStorageBinding({ env: f.env, platform: 'linux', homeDir: f.home })
    expect(selectStartupStorage(defaultBinding, storageLocationFile(f.home)).root).toBe(selected)
    const restarted = await initializeDesktopStorage(f.discover(), f.hooks, async () => { throw new Error('accepted validation must not replay') })
    try { expect(restarted.binding.root).toBe(selected) }
    finally { await restarted.release() }
  })

  it('keeps the old pointer through failed validation and recovers accepted publication without revalidating', async () => {
    const f = fixture()
    const selected = path.join(f.home, 'portable-root')
    const pointer = JSON.stringify({ mode: 'portable', portable_dir: selected })
    f.put(f.userData, 'app-mode.json', pointer)
    const file = storageLocationFile(f.home)
    await expect(initializeDesktopStorage(f.discover(), f.hooks, async () => { throw new Error('validation interrupted') })).rejects.toThrow('validation interrupted')
    expect(readStorageLocation(file)).toBeUndefined()
    expect(readFileSync(path.join(f.userData, 'app-mode.json'), 'utf8')).toBe(pointer)

    const database = new DatabaseSync(file)
    try {
      database.exec("CREATE TRIGGER interrupt_publication BEFORE INSERT ON active_root BEGIN SELECT RAISE(ABORT, 'publication interrupted'); END")
      await expect(initializeDesktopStorage(f.discover(), f.hooks, async () => {})).rejects.toThrow('publication interrupted')
      expect(readStorageLocation(file)).toBeUndefined()
      expect(readFileSync(path.join(f.userData, 'app-mode.json'), 'utf8')).toBe(pointer)
      expect((await readStorageMigrationStatus(f.discover().binding))?.state).toBe('cleanup-pending')
      database.exec('DROP TRIGGER interrupt_publication')
    } finally { database.close() }

    const lease = await initializeDesktopStorage(f.discover(), f.hooks, async () => { throw new Error('accepted validation must not replay') })
    await lease.release()
    expect(existsSync(path.join(f.userData, 'app-mode.json'))).toBe(false)
    expect(f.discover().binding.root).toBe(selected)
  })

  it.each(['environment', 'chromium'])('does not persist a launch-only %s root after migrating old files', async override => {
    const f = fixture()
    const defaultRoot = f.discover().binding.root
    const selected = path.join(f.home, 'override-root')
    if (override === 'environment') f.env.CLAUDE_CONFIG_DIR = selected
    else f.switches['user-data-dir'] = selected
    f.owned(f.userData, { 'projects/legacy.jsonl': 'legacy data' })
    const validate = vi.fn(async () => {})
    const lease = await initializeDesktopStorage(f.discover(), f.hooks, validate)
    try { expect(lease.binding.root).toBe(selected) }
    finally { await lease.release() }
    expect(validate).toHaveBeenCalledOnce()
    expect(readStorageLocation(storageLocationFile(f.home))).toBeUndefined()
    delete f.env.CLAUDE_CONFIG_DIR
    delete f.switches['user-data-dir']
    expect(f.discover().binding.root).toBe(defaultRoot)
  })

  it('inspects a portable-selected root for its own conflicting retained pointer', () => {
    const f = fixture()
    const selected = path.join(f.home, 'portable-root')
    const next = path.join(f.home, 'unexpected-next-root')
    const first = JSON.stringify({ mode: 'portable', portable_dir: selected })
    const second = JSON.stringify({ mode: 'portable', portable_dir: next, future: true })
    f.put(f.userData, 'app-mode.json', first)
    f.put(selected, 'app-mode.json', second)
    expect(f.discover).toThrow('Conflicting storage root selections in the selected portable profile')
    expect(readFileSync(path.join(f.userData, 'app-mode.json'), 'utf8')).toBe(first)
    expect(readFileSync(path.join(selected, 'app-mode.json'), 'utf8')).toBe(second)
    expect(existsSync(next)).toBe(false)
  })

  it('defers a v1 journal inside a portable-selected root to the cold inspector and rejects malformed evidence', async () => {
    const f = fixture()
    const selected = path.join(f.home, 'portable-root')
    const journal = '{"stage":"restarting","future":true}'
    f.put(f.userData, 'app-mode.json', JSON.stringify({ mode: 'portable', portable_dir: selected }))
    f.put(selected, 'data-migration-v1.json', journal)
    const launch = f.discover()
    expect(launch.binding.root).toBe(selected)
    expect(launch.issues).toEqual([])
    await expect(initializeDesktopStorage(launch, f.hooks, async () => {})).rejects.toThrow('Unsupported migration recovery record')
    expect(launch.sources.map(source => source.directory)).not.toContain(selected)
    expect(readFileSync(path.join(selected, 'data-migration-v1.json'), 'utf8')).toBe(journal)
  })

  it('treats an empty environment override as the platform default', () => {
    const f = fixture()
    f.env.CLAUDE_CONFIG_DIR = ''
    expect(f.discover().binding).toEqual(resolveStorageBinding({ env: f.env, platform: 'linux', homeDir: f.home }))
  })

  it('rejects relative environment roots and empty explicit Chromium roots', () => {
    const f = fixture()
    f.env.CLAUDE_CONFIG_DIR = 'relative-root'
    expect(f.discover).toThrow('absolute directory')
    delete f.env.CLAUDE_CONFIG_DIR
    f.switches['user-data-dir'] = ''
    expect(f.discover).toThrow('absolute directory')
  })

  it('rejects dangling root aliases instead of treating them as fresh directories', () => {
    const f = fixture()
    const alias = path.join(f.home, 'dangling')
    symlinkSync(path.join(f.home, 'missing'), alias, 'junction')
    expect(() => desktopStorageIdentity(path.join(alias, 'root'))).toThrow()
  })

  it('rejects custom roots inside the application installation', () => {
    const f = fixture()
    f.env.CLAUDE_CONFIG_DIR = path.join(f.home, 'install', 'data')
    expect(f.discover).toThrow('outside the application install directory')
  })

  it('rejects malformed v1 evidence before importing shared desktop state', async () => {
    const f = fixture()
    f.put(f.userData, 'data-migration-v1.json', '{"stage":"restarting","future":1}')
    f.put(path.join(f.home, '.claude'), 'window-state.json', '{"width":1200}')
    const launch = f.discover()
    expect(launch.issues).toEqual([])
    await expect(initializeDesktopStorage(launch, f.hooks, async () => {})).rejects.toThrow('Unsupported migration recovery record')
    expect(existsSync(launch.binding.root)).toBe(false)
    expect(readFileSync(path.join(f.userData, 'data-migration-v1.json'), 'utf8')).toBe('{"stage":"restarting","future":1}')
  })

  it('discovers only fixed flat index files in the selected internal directory, not its active contents', () => {
    const f = fixture()
    const root = f.launch.binding.root
    f.env.CLAUDE_CONFIG_DIR = root
    f.owned(root, { 'echoflow-code/db/index-v1.sqlite': 'active', 'echoflow-code/settings.json': '{}' })
    expect(f.discover().sources).toEqual([])
    f.put(root, 'echoflow-code/trace-index-v1.sqlite-wal', 'flat sidecar')
    expect(f.discover().sources).toEqual([{
      directory: path.join(root, 'echoflow-code'), markerRoot: root,
      destination: 'echoflow-code', layout: 'flat-indexes',
    }])
    expect(readFileSync(path.join(root, 'echoflow-code/db/index-v1.sqlite'), 'utf8')).toBe('active')
    expect(existsSync(path.join(root, 'echoflow-code/migrations'))).toBe(false)
  })

  it.each([`${LEGACY_INTERNAL_DIRNAMES[0]}/providers.json`, 'app-mode.json', 'window-state.json'])('rejects migration through a linked shared parent for %s', name => {
    const f = fixture()
    const external = path.join(f.home, 'external')
    f.put(external, 'settings.json', '{"foreign":true}')
    symlinkSync(external, path.join(f.home, '.claude'), 'junction')
    expect(f.discover().sources).toEqual([])
    const bytes = '{"providers":[],"activeId":null,"mode":"default","width":1200,"height":800}'
    f.put(external, name, bytes)
    expect(f.discover).toThrow(/linked legacy storage/i)
    expect(readFileSync(path.join(external, name), 'utf8')).toBe(bytes)
  })

  it('only inventories the product subtree of shared .claude', () => {
    const f = fixture()
    const shared = path.join(f.home, '.claude')
    f.put(shared, 'sentinel', 'not owned')
    f.put(shared, 'cc-haha/providers.json', '{"version":1,"providers":[]}')
    const launch = f.discover()
    expect(launch.sources).toEqual([{
      directory: path.join(shared, 'cc-haha'), markerRoot: shared,
      ownership: 'legacy-internal', destination: 'echoflow-code',
    }])
    expect(readFileSync(path.join(shared, 'sentinel'), 'utf8')).toBe('not owned')
  })
})

describe('desktop shared-transaction startup admission', () => {
  it('admits a fresh root without a legacy validation run and returns a releasable lifetime lease', async () => {
    const f = fixture()
    const validate = vi.fn(async () => {})
    const lease = await initializeDesktopStorage(f.launch, f.hooks, validate)
    try {
      expect(validate).not.toHaveBeenCalled()
      expect(JSON.parse(readFileSync(path.join(f.launch.binding.root, 'app.json'), 'utf8'))).toEqual(buildEchoFlowOwnershipMarker())
      expect(readdirSync(path.join(f.launch.binding.internalDir, 'migrations', 'writers'))).toHaveLength(1)
    } finally { await lease.release() }
    expect(readdirSync(path.join(f.launch.binding.internalDir, 'migrations', 'writers'))).toEqual([])
  })

  it('does not take the migration exclusion lock for an already-ready root with another leased writer', async () => {
    const f = fixture()
    const existing = await acquireStorageWriter(f.launch.binding)
    let desktop: Awaited<ReturnType<typeof initializeDesktopStorage>> | undefined
    try {
      desktop = await initializeDesktopStorage(f.launch, f.hooks, async () => {})
      expect(readdirSync(path.join(f.launch.binding.internalDir, 'migrations', 'writers'))).toHaveLength(2)
      expect(f.hooks.assertQuiescent).not.toHaveBeenCalled()
    } finally {
      await desktop?.release()
      await existing.release()
    }
  })

  it('unions two owned sources, validates before cleanup, then never reimports or rewrites a retired profile', async () => {
    const f = fixture()
    const root = f.launch.binding.root
    f.owned(root, { 'projects/current.jsonl': 'current' })
    const first = f.owned(path.join(f.home, 'legacy-a'), { 'Local Storage/leveldb/000001.log': 'chromium' })
    const second = f.owned(path.join(f.home, 'legacy-b'), { 'projects/second.jsonl': 'second' })
    f.launch.sources = [first, second]
    const validate = vi.fn(async () => {
      expect(existsSync(first.directory)).toBe(true)
      expect(readFileSync(path.join(root, 'Local Storage/leveldb/000001.log'), 'utf8')).toBe('chromium')
      await expect(acquireStorageWriter(f.launch.binding)).rejects.toThrow('validation-required')
    })
    const lease = await initializeDesktopStorage(f.launch, f.hooks, validate)
    await lease.release()
    expect(validate).toHaveBeenCalledOnce()
    expect(existsSync(first.directory)).toBe(false)
    expect(existsSync(second.directory)).toBe(false)
    expect(readFileSync(path.join(root, 'projects/current.jsonl'), 'utf8')).toBe('current')
    const transactions = path.join(f.launch.binding.internalDir, 'migrations')
    const transaction = readdirSync(transactions).find(name => /^[a-f0-9-]{36}$/.test(name))!
    expect(readFileSync(path.join(transactions, transaction, 'sources', '0', 'Local Storage/leveldb/000001.log'), 'utf8')).toBe('chromium')
    const restarted = await initializeDesktopStorage({ ...f.launch, sources: [] }, f.hooks, validate)
    await restarted.release()
    expect(validate).toHaveBeenCalledOnce()
    f.owned(first.directory, { 'Local Storage/leveldb/000001.log': 'late old writer' })
    await expect(initializeDesktopStorage(f.launch, f.hooks, validate)).rejects.toThrow()
    expect(readFileSync(path.join(first.directory, 'Local Storage/leveldb/000001.log'), 'utf8')).toBe('late old writer')
    expect(readFileSync(path.join(root, 'Local Storage/leveldb/000001.log'), 'utf8')).toBe('chromium')
  })

  it('does not accept, clean old sources or admit writers after restricted validation fails', async () => {
    const f = fixture()
    const source = f.owned(path.join(f.home, 'legacy'), { 'projects/keep.jsonl': 'keep' })
    f.launch.sources = [source]
    await expect(initializeDesktopStorage(f.launch, f.hooks, async () => { throw new Error('Native profile rejected') })).rejects.toThrow('Native profile rejected')
    expect(readFileSync(path.join(source.directory, 'projects/keep.jsonl'), 'utf8')).toBe('keep')
    await expect(acquireStorageWriter(f.launch.binding)).rejects.toThrow('validation-required')
    const lease = await initializeDesktopStorage(f.launch, f.hooks, async () => {})
    await lease.release()
    expect(existsSync(source.directory)).toBe(false)
  })

  // These cases persist one migration, recover interrupted cleanup and recheck a second source.
  it.each(['none', 'owned', 'unowned'] as const)('rediscovers sources after accepted cleanup recovery: %s', { timeout: 20_000 }, async variant => {
    const f = fixture()
    f.env.CLAUDE_CONFIG_DIR = f.launch.binding.root
    const source = f.owned(f.userData, { 'projects/accepted.jsonl': 'accepted bytes' })
    const imported = await executeStorageMigration({ binding: f.launch.binding, sources: [source], hooks: f.hooks })
    expect(imported.state).toBe('validation-required')
    f.put(source.directory, 'projects/accepted.jsonl', 'temporary late bytes')
    expect((await completeStorageMigration(f.launch.binding, imported.id!, f.hooks)).state).toBe('cleanup-pending')
    f.put(source.directory, 'projects/accepted.jsonl', 'accepted bytes')
    // The worker receives a structured clone, not a discovery callback.
    const launch = structuredClone(f.discover())
    expect(launch.sources.map(item => item.directory)).toContain(source.directory)
    const appeared = path.join(f.env.XDG_CONFIG_HOME!, 'claude-code-desktop')
    let injected = false
    f.hooks.assertQuiescent = async () => {
      if (injected || variant === 'none') return
      injected = true
      if (variant === 'owned') f.owned(appeared, { 'projects/new.jsonl': 'new source' })
      else f.put(appeared, 'Preferences', 'unknown owner')
    }
    const validate = vi.fn(async () => {
      expect(existsSync(source.directory)).toBe(false)
      expect(readFileSync(path.join(launch.binding.root, 'projects/new.jsonl'), 'utf8')).toBe('new source')
      expect(existsSync(appeared)).toBe(true)
      await expect(acquireStorageWriter(launch.binding)).rejects.toThrow('validation-required')
    })
    if (variant === 'unowned') {
      await expect(initializeDesktopStorage(launch, f.hooks, validate)).rejects.toThrow('Unproven or future storage ownership')
      expect(readFileSync(path.join(appeared, 'Preferences'), 'utf8')).toBe('unknown owner')
      expect(validate).not.toHaveBeenCalled()
    } else {
      const lease = await initializeDesktopStorage(launch, f.hooks, validate)
      await lease.release()
      expect(validate).toHaveBeenCalledTimes(variant === 'owned' ? 1 : 0)
      expect((await readStorageMigrationStatus(launch.binding))?.state).toBe('ready')
      expect(existsSync(appeared)).toBe(false)
    }
    expect(existsSync(source.directory)).toBe(false)
    expect(readFileSync(path.join(launch.binding.root, 'projects/accepted.jsonl'), 'utf8')).toBe('accepted bytes')
    const transactions = path.join(launch.binding.internalDir, 'migrations')
    expect(readFileSync(path.join(transactions, imported.id!, 'sources/0/projects/accepted.jsonl'), 'utf8')).toBe('accepted bytes')
    expect(readdirSync(transactions).filter(name => /^[a-f0-9-]{36}$/.test(name))).toHaveLength(variant === 'owned' ? 2 : 1)
    const writers = path.join(transactions, 'writers')
    expect(existsSync(writers) ? readdirSync(writers) : []).toEqual([])
  })

  it('still blocks a retired profile recreated while accepted recovery finishes', { timeout: 20_000 }, async () => {
    const f = fixture()
    f.env.CLAUDE_CONFIG_DIR = f.launch.binding.root
    const source = f.owned(f.userData, { 'projects/accepted.jsonl': 'accepted bytes' })
    const imported = await executeStorageMigration({ binding: f.launch.binding, sources: [source], hooks: f.hooks })
    expect(imported.state).toBe('validation-required')
    f.put(source.directory, 'projects/accepted.jsonl', 'temporary late bytes')
    expect((await completeStorageMigration(f.launch.binding, imported.id!, f.hooks)).state).toBe('cleanup-pending')
    f.put(source.directory, 'projects/accepted.jsonl', 'accepted bytes')
    const launch = structuredClone(f.discover())
    f.hooks.cleanupResources = async () => { f.owned(source.directory, { 'projects/accepted.jsonl': 'fork bytes' }) }
    const validate = vi.fn(async () => {})
    await expect(initializeDesktopStorage(launch, f.hooks, validate)).rejects.toThrow('Retired storage root')
    expect(validate).not.toHaveBeenCalled()
    expect(readFileSync(path.join(source.directory, 'projects/accepted.jsonl'), 'utf8')).toBe('fork bytes')
    expect(readFileSync(path.join(launch.binding.root, 'projects/accepted.jsonl'), 'utf8')).toBe('accepted bytes')
    const writers = path.join(launch.binding.internalDir, 'migrations/writers')
    expect(existsSync(writers) ? readdirSync(writers) : []).toEqual([])
  })

  it('does not infer complete-profile ownership from Chromium files', async () => {
    const f = fixture()
    const unowned = path.join(f.home, 'unknown-profile')
    f.put(unowned, 'Preferences', '{"unknown":true}')
    f.launch.sources = [{ directory: unowned, markerRoot: unowned }]
    await expect(initializeDesktopStorage(f.launch, f.hooks, async () => {})).rejects.toThrow()
    expect(readdirSync(unowned)).toEqual(['Preferences'])
    expect(readFileSync(path.join(unowned, 'Preferences'), 'utf8')).toBe('{"unknown":true}')
  })

  it('blocks before creating a profile when discovery or full owner verification fails', async () => {
    const f = fixture()
    f.launch.issues = ['Unresolved old profile']
    await expect(initializeDesktopStorage(f.launch, f.hooks, async () => {})).rejects.toThrow('Unresolved old profile')
    expect(existsSync(f.launch.binding.root)).toBe(false)
    f.launch.issues = []
    const source = f.owned(path.join(f.home, 'active-profile'), { 'Preferences': '{}' })
    f.launch.sources = [source]
    f.hooks.assertQuiescent = async () => { throw new Error('Chromium still owns the profile') }
    await expect(initializeDesktopStorage(f.launch, f.hooks, async () => {})).rejects.toThrow('Chromium still owns the profile')
    expect(readFileSync(path.join(source.directory, 'Preferences'), 'utf8')).toBe('{}')
    expect(existsSync(path.join(f.launch.binding.root, 'Preferences'))).toBe(false)
  })
})

describe('desktop complete-root relaunch', () => {
  it('drops consumed move controls without dropping unrelated arguments or positional values', () => {
    const root = path.join(os.tmpdir(), 'selected complete root')
    const move = { source: path.join(os.tmpdir(), 'source'), id: '11111111-1111-4111-8111-111111111111', proof: 'a'.repeat(64) + ':1:2' }
    const args = desktopMoveRelaunchArgs(['main.cjs', '--flag', 'echoflowcode://callback'], root, move)
    expect(desktopStorageRelaunchArgs([...args, '--', '--user-data-dir=positional'], { move }))
      .toEqual(['main.cjs', '--flag', 'echoflowcode://callback', '--', '--user-data-dir=positional'])
  })

  it('drops a completed adoption request while preserving its externally selected root', () => {
    const source = path.join(os.tmpdir(), 'openai-oauth.json')
    const adoption = { kind: 'openai-oauth' as const, source, id: '11111111-1111-4111-8111-111111111111', proof: 'a'.repeat(64) + ':1:2:3' }
    const rootArg = `--user-data-dir=${path.join(os.tmpdir(), 'selected')}`
    const args = ['main.cjs', rootArg, '--echoflow-openai-oauth-source', source, `--echoflow-openai-oauth-id=${adoption.id}`, `--echoflow-openai-oauth-proof=${adoption.proof}`]
    expect(desktopStorageRelaunchArgs(args, { adoption })).toEqual(['main.cjs', rootArg])
  })
})
