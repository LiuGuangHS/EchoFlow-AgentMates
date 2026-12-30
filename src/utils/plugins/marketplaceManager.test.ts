import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import * as syncFs from 'node:fs'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { getOriginalCwd, setOriginalCwd } from '../../bootstrap/state.js'
import { getFsImplementation } from '../fsOperations.js'
import * as gitignore from '../git/gitignore.js'
import * as settings from '../settings/settings.js'
import { resetSettingsCache } from '../settings/settingsCache.js'
import * as addDir from './addDirPluginSettings.js'
import {
  addMarketplaceSource,
  clearMarketplacesCache,
  type DeclaredMarketplace,
  getDeclaredMarketplaces,
  getMarketplaceCacheOnly,
  getMarketplacesCacheDir,
  getPluginById,
  getPluginByIdCacheOnly,
  isStrictMarketplaceCachePath,
  loadKnownMarketplacesConfig,
  refreshMarketplace,
  removeMarketplaceSource,
  saveKnownMarketplacesConfig,
  saveMarketplaceToSettings,
  setMarketplaceAutoUpdate,
} from './marketplaceManager.js'
import { OFFICIAL_MARKETPLACE_NAME, OFFICIAL_MARKETPLACE_SOURCE } from './officialMarketplace.js'
import { diffMarketplaces } from './reconciler.js'

describe('declared marketplace sources', () => {
  afterEach(() => mock.restore())

  test('only an implicit official source is a fallback and merged settings win over add-dir', () => {
    spyOn(addDir, 'getAddDirEnabledPlugins').mockReturnValue({ ['sample@' + OFFICIAL_MARKETPLACE_NAME]: true })
    spyOn(addDir, 'getAddDirExtraMarketplaces').mockReturnValue({
      fixture: { source: { source: 'github', repo: 'fixture/add-dir' } },
    })
    const merged = spyOn(settings, 'getInitialSettings').mockReturnValue({
      extraKnownMarketplaces: { fixture: { source: { source: 'github', repo: 'fixture/explicit' }, autoUpdate: false } },
    })
    expect(getDeclaredMarketplaces()).toEqual({
      [OFFICIAL_MARKETPLACE_NAME]: { source: OFFICIAL_MARKETPLACE_SOURCE, sourceIsFallback: true },
      fixture: { source: { source: 'github', repo: 'fixture/explicit' }, autoUpdate: false },
    })
    merged.mockReturnValue({
      extraKnownMarketplaces: {
        [OFFICIAL_MARKETPLACE_NAME]: { source: { source: 'github', repo: 'fixture/mirror' } },
      },
    })
    expect(getDeclaredMarketplaces()[OFFICIAL_MARKETPLACE_NAME]).toEqual({
      source: { source: 'github', repo: 'fixture/mirror' },
    })
  })

  test('an incomplete winning declaration cannot schedule a fetch from a lower priority source', () => {
    spyOn(addDir, 'getAddDirEnabledPlugins').mockReturnValue({})
    spyOn(addDir, 'getAddDirExtraMarketplaces').mockReturnValue({
      fixture: { source: { source: 'github', repo: 'fixture/add-dir' } },
    })
    const incompleteSettings: {
      getInitialSettings(): { extraKnownMarketplaces?: Record<string, Partial<DeclaredMarketplace>> }
    } = settings
    spyOn(incompleteSettings, 'getInitialSettings').mockReturnValue({
      extraKnownMarketplaces: {
        fixture: { autoUpdate: false },
        other: { source: { source: 'github', repo: 'fixture/other' } },
      },
    })
    expect(diffMarketplaces(getDeclaredMarketplaces(), {})).toEqual({
      missing: ['other'], sourceChanged: [], upToDate: [],
    })
  })
})

describe('marketplace cache deletion safety', () => {
  let tempDir: string
  let originalConfigDir: string | undefined
  let originalPluginCacheDir: string | undefined
  let project: string

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'marketplace-cache-safe-'))
    project = getOriginalCwd()
    setOriginalCwd(path.join(tempDir, 'project'))
    resetSettingsCache()
    originalConfigDir = process.env.CLAUDE_CONFIG_DIR
    originalPluginCacheDir = process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR
    process.env.CLAUDE_CONFIG_DIR = path.join(tempDir, '.claude')
    delete process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR
    clearMarketplacesCache()
  })

  afterEach(async () => {
    setOriginalCwd(project)
    resetSettingsCache()
    clearMarketplacesCache()
    if (originalConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR
    } else {
      process.env.CLAUDE_CONFIG_DIR = originalConfigDir
    }
    if (originalPluginCacheDir === undefined) {
      delete process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR
    } else {
      process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR = originalPluginCacheDir
    }
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  async function registryFixture(bom = '') {
    const dir = path.join(process.env.CLAUDE_CONFIG_DIR!, 'plugins')
    const file = path.join(dir, 'known_marketplaces.json')
    const catalog = path.join(tempDir, 'local-marketplace', '.claude-plugin', 'marketplace.json')
    const market = {
      installLocation: catalog, lastUpdated: '2026-01-01',
      source: { source: 'file', path: catalog, futureSource: { mode: 'private' } },
      futureMarket: { retain: true },
    }
    await fs.mkdir(dir, { recursive: true })
    await fs.mkdir(path.dirname(catalog), { recursive: true })
    await fs.writeFile(catalog, JSON.stringify({
      name: 'tools', owner: { name: 'Test' }, plugins: [{ name: 'demo', source: './tool' }],
    }))
    await fs.writeFile(file, bom + JSON.stringify({ tools: market, other: market }))
    return { file, market, catalog, preferences: path.join(path.dirname(dir), 'settings.json') }
  }

  test.each(['add', 'toggle', 'remove'])('marketplace intent preserves concurrent choices during %s', async action => {
    const { market, preferences, catalog } = await registryFixture()
    const tools = { source: market.source, autoUpdate: false, future: 42 }
    const other = { source: { source: 'github', repo: 'test/before' } }
    const before = {
      extraKnownMarketplaces: { tools, other },
      enabledPlugins: { 'old@other': true, 'demo@tools': true },
    }
    await fs.writeFile(preferences, JSON.stringify(before))
    expect(settings.getSettingsForSource('userSettings')?.enabledPlugins?.['old@other']).toBe(true)
    const latest = { source: { source: 'github', repo: 'test/current' }, unknown: true }
    const choices = { 'old@other': false, 'new@other': true }
    await fs.writeFile(preferences, JSON.stringify({
      extraKnownMarketplaces: { tools, other: latest },
      enabledPlugins: { ...choices, 'new@tools': true },
    }))
    const added = { source: { source: 'file' as const, path: catalog } }
    if (action === 'add') saveMarketplaceToSettings('added', added)
    if (action === 'toggle') await setMarketplaceAutoUpdate('tools', true)
    if (action === 'remove') await removeMarketplaceSource('tools')
    expect(JSON.parse(await fs.readFile(preferences, 'utf8'))).toEqual({
      extraKnownMarketplaces: {
        other: latest,
        ...(action === 'add' && { tools, added }),
        ...(action === 'toggle' && { tools: { ...tools, autoUpdate: true } }),
      },
      enabledPlugins: action === 'remove' ? choices : { ...choices, 'new@tools': true },
    })
  })

  test('marketplace intent replaces the old URL and its private headers together', async () => {
    const { preferences } = await registryFixture()
    const old = { source: 'url', url: 'https://old.invalid/list', headers: { 'X-Fixture': 'old' } }
    const next = { source: 'url' as const, url: 'https://new.invalid/list' }
    await fs.writeFile(preferences, JSON.stringify({ extraKnownMarketplaces: { tools: { source: old, future: true } } }))
    saveMarketplaceToSettings('tools', { source: next })
    expect(JSON.parse(await fs.readFile(preferences, 'utf8')).extraKnownMarketplaces.tools).toEqual({
      source: next, future: true,
    })
  })

  test('marketplace intent reports rejected saves and retries a partially applied toggle', async () => {
    const { preferences, market, file } = await registryFixture()
    const declaration = { source: market.source, autoUpdate: false }
    await fs.writeFile(preferences, JSON.stringify({ extraKnownMarketplaces: { tools: declaration } }))
    await fs.writeFile(file, JSON.stringify({ tools: { ...market, autoUpdate: true } }))
    await fs.mkdir(preferences + '.lock')
    try {
      expect(() => saveMarketplaceToSettings('other', { source: { source: 'github', repo: 'test/r' } })).toThrow()
      await expect(setMarketplaceAutoUpdate('tools', true)).rejects.toThrow()
    } finally {
      await fs.rmdir(preferences + '.lock')
    }
    await setMarketplaceAutoUpdate('tools', true)
    expect(JSON.parse(await fs.readFile(preferences, 'utf8')).extraKnownMarketplaces.tools).toEqual({
      ...declaration, autoUpdate: true,
    })
  })

  test('marketplace intent toggles the original relative project declaration in place', async () => {
    const { catalog } = await registryFixture()
    const projectFile = settings.getSettingsFilePathForSource('projectSettings')!
    const source = { source: 'file' as const, path: path.relative(getOriginalCwd(), catalog) }
    await fs.mkdir(path.dirname(projectFile), { recursive: true })
    await fs.mkdir(path.join(getOriginalCwd(), '.git'))
    await fs.writeFile(projectFile, JSON.stringify({ extraKnownMarketplaces: { tools: { source } } }))
    expect(diffMarketplaces({ tools: { source } }, await loadKnownMarketplacesConfig())).toEqual({
      missing: [], sourceChanged: [], upToDate: ['tools'],
    })
    await setMarketplaceAutoUpdate('tools', true)
    expect(JSON.parse(await fs.readFile(projectFile, 'utf8')).extraKnownMarketplaces.tools).toEqual({
      source, autoUpdate: true,
    })
  })

  test.each(['plain', 'BOM'])('standalone marketplace registration survives cache-only reload with %s', async encoding => {
    const file = path.join(tempDir, 'standalone', 'list.json')
    const catalog = { name: 'one', owner: { name: 'One' }, plugins: [{ name: 'demo', source: './demo' }] }
    await fs.mkdir(path.dirname(file))
    await fs.writeFile(file, (encoding === 'BOM' ? '\uFEFF' : '') + JSON.stringify(catalog))
    await addMarketplaceSource({ source: 'file', path: file })
    clearMarketplacesCache()
    expect((await getPluginByIdCacheOnly('demo@one'))?.marketplaceInstallLocation).toBe(file)
  })

  test('standalone marketplace repair returns the location that survives a restart', async () => {
    const { file, market, catalog } = await registryFixture()
    await fs.writeFile(file, JSON.stringify({ tools: { ...market, installLocation: path.join(tempDir, 'missing') } }))
    const repaired = await getPluginById('demo@tools')
    expect(repaired?.marketplaceInstallLocation).toBe(path.dirname(path.dirname(catalog)))
    clearMarketplacesCache()
    expect(await getPluginByIdCacheOnly('demo@tools')).toEqual(repaired)
  })

  test('standalone marketplace registration refuses damaged bytes without overwriting the registry', async () => {
    const { file } = await registryFixture()
    const before = await fs.readFile(file)
    const list = path.join(tempDir, 'new.json')
    await fs.writeFile(list, Buffer.from('{"name":"new","owner":{"name":"\xff"},"plugins":[]}', 'latin1'))
    await expect(addMarketplaceSource({ source: 'file', path: list })).rejects.toThrow()
    expect(await fs.readFile(file)).toEqual(before)
  })

  test.each(['settings', 'installations'])('marketplace removal can retry after rejected %s', async kind => {
    const { file, preferences, market } = await registryFixture()
    const original = await fs.readFile(file)
    const registrations = path.join(path.dirname(file), 'installed_plugins.json')
    const settingsData = JSON.stringify({ extraKnownMarketplaces: { tools: { source: market.source } } })
    await fs.writeFile(preferences, settingsData)
    if (kind === 'settings') await fs.mkdir(preferences + '.lock')
    else await fs.writeFile(registrations, JSON.stringify({ version: 99, plugins: {} }))
    await expect(removeMarketplaceSource('tools')).rejects.toThrow()
    expect(await fs.readFile(file)).toEqual(original)
    expect(await fs.readFile(preferences, 'utf8')).toBe(settingsData)
    if (kind === 'settings') await fs.rmdir(preferences + '.lock')
    else await fs.unlink(registrations)
    await removeMarketplaceSource('tools')
    expect(await loadKnownMarketplacesConfig()).not.toHaveProperty('tools')
    expect(JSON.parse(await fs.readFile(preferences, 'utf8')).extraKnownMarketplaces).toEqual({})
  })

  test.each(['local', 'shared', 'nested', 'unrelated'])('marketplace removal retains %s catalog data', async kind => {
    const { file, market } = await registryFixture()
    const root = path.join(getMarketplacesCacheDir(), 'tools')
    const location = kind === 'nested' ? path.join(root, 'another') : root
    const marker = path.join(location, 'keep')
    await fs.mkdir(location, { recursive: true })
    await fs.writeFile(marker, 'keep')
    const entry = { ...market, source: { source: 'github', repo: 'test/r' }, installLocation: root }
    const local = { ...market, source: { source: 'directory', path: root }, installLocation: root }
    await fs.writeFile(file, JSON.stringify({
      tools: kind === 'local' ? local : kind === 'unrelated' ? market : entry,
      other: kind === 'nested' || kind === 'shared' ? { ...entry, installLocation: location } : market,
    }))
    await removeMarketplaceSource('tools')
    expect(await fs.readFile(marker, 'utf8')).toBe('keep')
    expect(await loadKnownMarketplacesConfig()).toHaveProperty('other')
  })

  test('marketplace removal cleans only the registered unshared remote cache', async () => {
    const { file, market } = await registryFixture()
    const cache = path.join(getMarketplacesCacheDir(), 'tools')
    await fs.mkdir(cache, { recursive: true })
    await fs.writeFile(cache + '.json', 'other')
    const entry = { ...market, source: { source: 'github', repo: 'test/r' }, installLocation: cache }
    await fs.writeFile(file, JSON.stringify({ tools: entry }))
    await removeMarketplaceSource('tools')
    expect(await fs.stat(cache).catch(error => error.code)).toBe('ENOENT')
    expect(await fs.readFile(cache + '.json', 'utf8')).toBe('other')
  })

  test('inline marketplace publication keeps the previous cache until its registration commits', async () => {
    const initial = { source: 'settings' as const, name: 'tools', owner: { name: 'First' }, plugins: [] }
    await addMarketplaceSource(initial)
    const before = (await loadKnownMarketplacesConfig()).tools!
    const previous = await fs.readdir(getMarketplacesCacheDir())
    const next = { ...initial, owner: { name: 'Second' } }
    const publish = spyOn(getFsImplementation(), 'renameSync').mockImplementationOnce(() => {
      throw new Error('registry busy')
    })
    try {
      await expect(addMarketplaceSource(next)).rejects.toThrow('registry busy')
      expect((await loadKnownMarketplacesConfig()).tools).toEqual(before)
      expect((await getMarketplaceCacheOnly('tools'))?.owner.name).toBe('First')
      expect(await fs.readdir(getMarketplacesCacheDir())).toEqual(previous)
    } finally {
      publish.mockRestore()
    }
    await addMarketplaceSource(next)
    expect((await getMarketplaceCacheOnly('tools'))?.owner.name).toBe('Second')
    expect(await fs.readdir(getMarketplacesCacheDir())).toHaveLength(1)
  })

  test('inline marketplace publication releases private staging after invalid input', async () => {
    await expect(addMarketplaceSource({ source: 'settings', name: '.', plugins: [] })).rejects.toThrow()
    expect(await fs.readdir(getMarketplacesCacheDir())).toEqual([])
  })

  test('inline marketplace publication releases the first catalog when the registry is busy', async () => {
    const lock = path.join(process.env.CLAUDE_CONFIG_DIR!, 'plugins', 'known_marketplaces.json.lock')
    await fs.mkdir(lock, { recursive: true })
    await expect(addMarketplaceSource({ source: 'settings', name: 'tools', plugins: [] })).rejects.toThrow()
    expect(await fs.readdir(getMarketplacesCacheDir())).toEqual([])
  })

  test('marketplace removal restores the catalog when the installation write loses its lease', async () => {
    using ignore = spyOn(gitignore, 'addFileGlobRuleToGitignore').mockResolvedValue(undefined)
    const { file, market, preferences } = await registryFixture()
    const scopes = [
      [preferences, true],
      [settings.getSettingsFilePathForSource('projectSettings')!, false],
      [settings.getSettingsFilePathForSource('localSettings')!, ['1.0.0', '2.0.0']],
    ] as const
    const originals = new Map<string, unknown>()
    for (const [location, choice] of scopes) {
      const original = {
        extraKnownMarketplaces: { tools: { source: market.source, autoUpdate: false, future: choice } },
        enabledPlugins: { 'demo@tools': choice, 'off@tools': false, 'demo@other': true },
        future: { theme: 'dark' },
      }
      await fs.mkdir(path.dirname(location), { recursive: true })
      await fs.writeFile(location, JSON.stringify(original))
      originals.set(location, original)
    }
    const installed = path.join(path.dirname(file), 'installed_plugins.json')
    const entry = { scope: 'user', installPath: path.join(tempDir, 'plugin'), version: '1.0.0' }
    const data = { version: 2, plugins: { 'demo@tools': [entry] } }
    await fs.writeFile(installed, JSON.stringify(data))
    await fs.mkdir(installed + '.lock')
    const publish = spyOn(getFsImplementation(), 'renameSync')
    try {
      await expect(removeMarketplaceSource('tools')).rejects.toThrow()
      expect(publish.mock.calls.filter(call => call[1] === file)).toHaveLength(2)
      expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ tools: market, other: market })
      expect(JSON.parse(await fs.readFile(installed, 'utf8'))).toEqual(data)
      for (const [location, original] of originals) {
        expect(JSON.parse(await fs.readFile(location, 'utf8'))).toEqual(original)
      }
    } finally {
      publish.mockRestore()
      await fs.rmdir(installed + '.lock')
    }
  })

  test.each(['other', 'tools'])('marketplace removal restores only deleted keys after lease takeover and edits to %s', async edited => {
    const { file, market, preferences } = await registryFixture()
    const installed = path.join(path.dirname(file), 'installed_plugins.json')
    const lock = installed + '.lock'
    const entry = { scope: 'user', installPath: path.join(tempDir, 'plugin'), version: '1.0.0' }
    const data = { version: 2, plugins: { 'demo@tools': [entry] } }
    await fs.writeFile(installed, JSON.stringify(data))
    await fs.writeFile(preferences, JSON.stringify({
      extraKnownMarketplaces: { tools: { source: market.source } },
      enabledPlugins: { 'demo@tools': true, 'pinned@tools': ['1.0.0'], 'demo@other': false },
      model: 'before',
    }))
    const replacement = { source: { source: 'github' as const, repo: 'fixture/new' }, autoUpdate: true }
    const newMarket = { ...market, ...replacement, lastUpdated: '2026-02-01' }
    const changes = {
      extraKnownMarketplaces: { tools: replacement },
      enabledPlugins: { 'demo@tools': false, 'new@tools': true, 'demo@other': true },
      model: 'after',
    }
    // Interleave a second writer after staging the installation table, before its lease check.
    const read = getFsImplementation().readFileBytesSync
    using takeover = spyOn(getFsImplementation(), 'readFileBytesSync').mockImplementation(target => {
      const bytes = read(target)
      if (target === installed && syncFs.existsSync(lock)) {
        syncFs.renameSync(lock, lock + '.retired')
        syncFs.mkdirSync(lock)
        const live = JSON.parse(syncFs.readFileSync(file, 'utf8'))
        syncFs.writeFileSync(file, JSON.stringify({ ...live, [edited]: newMarket }))
        const { error } = settings.updateSettingsForSource('userSettings', changes)
        if (error) throw error
      }
      return bytes
    })
    await expect(removeMarketplaceSource('tools')).rejects.toThrow()
    expect(await fs.exists(lock)).toBe(true)
    expect(JSON.parse(await fs.readFile(installed, 'utf8'))).toEqual(data)
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ tools: market, other: market, [edited]: newMarket })
    expect(JSON.parse(await fs.readFile(preferences, 'utf8'))).toEqual({
      ...changes, enabledPlugins: { ...changes.enabledPlugins, 'pinned@tools': ['1.0.0'] },
    })
  })

  test.each(['project', 'registry'])('marketplace removal restores earlier preferences when the %s write fails', async stage => {
    const { file, market, preferences } = await registryFixture()
    const projectFile = settings.getSettingsFilePathForSource('projectSettings')!
    const original = {
      extraKnownMarketplaces: { tools: { source: market.source, future: 1 } },
      enabledPlugins: { 'demo@tools': false },
    }
    const stored = JSON.stringify(original).replace('"future":1', '"future":1.0000000000000001')
    await fs.mkdir(path.dirname(projectFile), { recursive: true })
    await fs.writeFile(preferences, stored)
    await fs.writeFile(projectFile, JSON.stringify(original))
    const lock = (stage === 'project' ? projectFile : file) + '.lock'
    await fs.mkdir(lock)
    await expect(removeMarketplaceSource('tools')).rejects.toThrow()
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ tools: market, other: market })
    expect(JSON.parse(await fs.readFile(preferences, 'utf8'))).toEqual(original)
    expect(await fs.readFile(preferences, 'utf8')).toContain('1.0000000000000001')
    expect(JSON.parse(await fs.readFile(projectFile, 'utf8'))).toEqual(original)
    await fs.rmdir(lock)
    await removeMarketplaceSource('tools')
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ other: market })
    for (const location of [preferences, projectFile]) {
      expect(JSON.parse(await fs.readFile(location, 'utf8'))).toEqual({ extraKnownMarketplaces: {}, enabledPlugins: {} })
    }
  })

  test('marketplace removal does not undo a competing deletion in an unpublished scope', async () => {
    const { preferences } = await registryFixture()
    const projectFile = settings.getSettingsFilePathForSource('projectSettings')!
    const original = { enabledPlugins: { 'demo@tools': true } }
    const competing = JSON.stringify({ enabledPlugins: {}, model: 'new' })
    await fs.mkdir(path.dirname(projectFile), { recursive: true })
    await fs.writeFile(preferences, JSON.stringify(original))
    await fs.writeFile(projectFile, JSON.stringify(original))
    using stage = spyOn(getFsImplementation(), 'chmodSync').mockImplementation((target, mode) => {
      syncFs.chmodSync(target, mode)
      if (target.startsWith(projectFile + '.tmp.')) syncFs.writeFileSync(projectFile, competing)
    })
    await expect(removeMarketplaceSource('tools')).rejects.toThrow('Settings changed during the update')
    expect(await fs.readFile(projectFile, 'utf8')).toBe(competing)
    expect(JSON.parse(await fs.readFile(preferences, 'utf8'))).toEqual(original)
  })

  test('marketplace removal continues restoring earlier scopes when a rollback lease is busy', async () => {
    const { file, preferences } = await registryFixture()
    const projectFile = settings.getSettingsFilePathForSource('projectSettings')!
    const original = { enabledPlugins: { 'demo@tools': false } }
    await fs.mkdir(path.dirname(projectFile), { recursive: true })
    await fs.writeFile(preferences, JSON.stringify(original))
    await fs.writeFile(projectFile, JSON.stringify(original))
    const rename = getFsImplementation().renameSync
    using publish = spyOn(getFsImplementation(), 'renameSync').mockImplementation((from, to) => {
      if (to === file) {
        syncFs.mkdirSync(projectFile + '.lock')
        throw new Error('registry busy')
      }
      rename(from, to)
    })
    await expect(removeMarketplaceSource('tools')).rejects.toThrow('rollback was incomplete: registry busy')
    expect(await fs.exists(projectFile + '.lock')).toBe(true)
    expect(JSON.parse(await fs.readFile(preferences, 'utf8'))).toEqual(original)
  })

  test('reads a BOM registry at both cache-only entry points and when loading settings', async () => {
    const { catalog } = await registryFixture('\uFEFF')
    expect((await getMarketplaceCacheOnly('tools'))?.name).toBe('tools')
    expect((await getPluginByIdCacheOnly('demo@tools'))?.marketplaceInstallLocation).toBe(catalog)
    expect((await loadKnownMarketplacesConfig()).tools?.installLocation).toBe(catalog)
    await setMarketplaceAutoUpdate('tools', true)
    expect((await loadKnownMarketplacesConfig()).tools?.autoUpdate).toBe(true)
  })

  test('toggling marketplace updates preserves source, entry and other marketplace extensions', async () => {
    const { file, market } = await registryFixture()
    await setMarketplaceAutoUpdate('tools', true)
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({
      tools: { ...market, autoUpdate: true }, other: market,
    })
    await setMarketplaceAutoUpdate('tools', false)
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({
      tools: { ...market, autoUpdate: false }, other: market,
    })
  })

  test('a stale refresh cannot overwrite a newer marketplace choice', async () => {
    const { file } = await registryFixture()
    const stale = await loadKnownMarketplacesConfig()
    stale.other!.lastUpdated = 'later'
    await setMarketplaceAutoUpdate('tools', true)
    const current = await fs.readFile(file)
    await expect(saveKnownMarketplacesConfig(stale)).rejects.toThrow()
    expect(await fs.readFile(file)).toEqual(current)
  })

  test('changing marketplace source preserves the old catalog if publication fails', async () => {
    const { file, market, catalog } = await registryFixture()
    const previous = path.join(getMarketplacesCacheDir(), 'tools')
    const manifest = path.join(previous, 'marketplace.json')
    await fs.mkdir(previous, { recursive: true })
    await fs.writeFile(manifest, 'old catalog')
    const entry = { ...market, source: { source: 'github', repo: 'owner/repo' }, installLocation: previous }
    const original = JSON.stringify({ tools: entry })
    await fs.writeFile(file, original)
    const publish = spyOn(getFsImplementation(), 'renameSync').mockImplementationOnce(() => {
      throw new Error('registry busy')
    })
    try {
      await expect(addMarketplaceSource({ source: 'file', path: catalog })).rejects.toThrow('registry busy')
      expect(await fs.readFile(file, 'utf8')).toBe(original)
      expect(await fs.readFile(manifest, 'utf8')).toBe('old catalog')
    } finally {
      publish.mockRestore()
    }
    await addMarketplaceSource({ source: 'file', path: catalog })
    expect((await loadKnownMarketplacesConfig()).tools?.source).toEqual({ source: 'file', path: catalog })
    expect(await fs.stat(previous).catch(e => e.code)).toBe('ENOENT')
  })

  test.each(['invalid UTF-8', 'duplicate key'])('protects marketplace registry with %s before an update', async kind => {
    const { file, market } = await registryFixture()
    const entry = JSON.stringify(market)
    const bytes = kind === 'invalid UTF-8'
      ? Buffer.from(JSON.stringify({ tools: { ...market, extension: '\xff' } }), 'latin1')
      : Buffer.from('{"tools":' + entry + ',"tools":' + entry + '}')
    await fs.writeFile(file, bytes)
    await expect(setMarketplaceAutoUpdate('tools', true)).rejects.toThrow()
    expect(await fs.readFile(file)).toEqual(bytes)
  })

  test('treats only strict children of the marketplace cache as removable', async () => {
    const cacheDir = getMarketplacesCacheDir()
    expect(isStrictMarketplaceCachePath(cacheDir)).toBe(false)
    expect(isStrictMarketplaceCachePath(path.join(cacheDir, 'official'))).toBe(true)
    expect(isStrictMarketplaceCachePath(path.join(tempDir, '.claude'))).toBe(false)
  })

  test('does not delete the marketplace cache root from corrupted stored state', async () => {
    const cacheDir = getMarketplacesCacheDir()
    const sentinel = path.join(cacheDir, 'sentinel.txt')
    await fs.mkdir(cacheDir, { recursive: true })
    await fs.writeFile(sentinel, 'keep', 'utf-8')

    await fs.writeFile(
      path.join(process.env.CLAUDE_CONFIG_DIR!, 'plugins', 'known_marketplaces.json'),
      JSON.stringify({
        'safe-marketplace': {
          source: { source: 'github', repo: 'owner/repo' },
          installLocation: cacheDir,
          lastUpdated: new Date().toISOString(),
        },
      }),
      'utf-8',
    )

    const marketplaceRoot = path.join(tempDir, 'local-marketplace')
    const marketplaceJson = path.join(marketplaceRoot, '.claude-plugin', 'marketplace.json')
    await fs.mkdir(path.dirname(marketplaceJson), { recursive: true })
    await fs.writeFile(
      marketplaceJson,
      JSON.stringify({
        name: 'safe-marketplace',
        owner: { name: 'Test' },
        plugins: [],
      }),
      'utf-8',
    )

    await addMarketplaceSource({ source: 'file', path: marketplaceJson })

    await expect(fs.readFile(sentinel, 'utf-8')).resolves.toBe('keep')
  })

  test('refuses to refresh a remote marketplace whose installLocation is the cache root', async () => {
    const cacheDir = getMarketplacesCacheDir()
    const sentinel = path.join(cacheDir, 'sentinel.txt')
    await fs.mkdir(cacheDir, { recursive: true })
    await fs.writeFile(sentinel, 'keep', 'utf-8')

    await fs.writeFile(
      path.join(process.env.CLAUDE_CONFIG_DIR!, 'plugins', 'known_marketplaces.json'),
      JSON.stringify({
        unsafe: {
          source: { source: 'github', repo: 'owner/repo' },
          installLocation: cacheDir,
          lastUpdated: new Date().toISOString(),
        },
      }),
      'utf-8',
    )

    await expect(refreshMarketplace('unsafe')).rejects.toThrow(
      'has a corrupted installLocation',
    )
    await expect(fs.readFile(sentinel, 'utf-8')).resolves.toBe('keep')
  })
})
