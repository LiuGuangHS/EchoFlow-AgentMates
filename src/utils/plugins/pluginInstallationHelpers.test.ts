import '../../../preload.ts'
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as analytics from '../../services/analytics/index.js'
import * as settings from '../settings/settings.js'
import { resetSettingsCache } from '../settings/settingsCache.js'
import * as installed from './installedPluginsManager.js'
import { clearMarketplacesCache } from './marketplaceManager.js'
import { installPluginFromMarketplace } from './pluginInstallationHelpers.js'
import * as loader from './pluginLoader.js'
import { type PluginMarketplaceEntry, PluginMarketplaceEntrySchema } from './schemas.js'

const marketplaceName = 'fixture'
const pluginId = 'sample@fixture'
const sample = PluginMarketplaceEntrySchema().parse({
  name: 'sample', source: './sample', version: '1.0.0',
})
const dependency = PluginMarketplaceEntrySchema().parse({
  name: 'dep', source: './dep', version: '1.0.0',
})
const external = PluginMarketplaceEntrySchema().parse({
  name: 'sample', source: { source: 'github', repo: 'fixture/sample' },
})
let root: string
let previousConfigDir: string | undefined
let previousCacheDir: string | undefined

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'plugin-install-'))
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  previousCacheDir = process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR
  process.env.CLAUDE_CONFIG_DIR = root
  delete process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR
  resetSettingsCache()
  clearMarketplacesCache()
  installed.clearInstalledPluginsCache()
  spyOn(installed, 'getGitCommitSha').mockResolvedValue(undefined)
  spyOn(analytics, 'logEvent').mockImplementation(() => {})
})

afterEach(async () => {
  mock.restore()
  resetSettingsCache()
  clearMarketplacesCache()
  installed.clearInstalledPluginsCache()
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  if (previousCacheDir === undefined) delete process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR
  else process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR = previousCacheDir
  await rm(root, { recursive: true, force: true })
})

async function writeMarketplace(entries: PluginMarketplaceEntry[], kind: 'file' | 'directory') {
  const catalog = join(root, 'catalog')
  const folder = kind === 'file' ? catalog : join(catalog, '.claude-plugin')
  const manifest = join(folder, 'marketplace.json')
  await mkdir(folder, { recursive: true })
  await writeFile(manifest, JSON.stringify({ name: marketplaceName, owner: { name: 'Fixture' }, plugins: entries }))
  const installLocation = kind === 'file' ? manifest : catalog
  await mkdir(join(root, 'plugins'))
  await writeFile(join(root, 'plugins', 'known_marketplaces.json'), JSON.stringify({
    [marketplaceName]: {
      source: { source: kind, path: installLocation }, installLocation,
      lastUpdated: '2026-01-01T00:00:00.000Z',
    },
  }))
  return catalog
}

function install(entry: PluginMarketplaceEntry) {
  return installPluginFromMarketplace({ pluginId, marketplaceName, entry })
}

const marketplaceKinds: Array<'file' | 'directory'> = ['file', 'directory']
test.each(marketplaceKinds)('installs relative sources from a %s marketplace, including dependencies', async kind => {
  const entry = { ...sample, dependencies: ['dep'] }
  const pinned = { ...sample, name: 'other', source: './other', version: '2.0.0' }
  const entries = [entry, dependency, pinned]
  const catalog = await writeMarketplace(entries, kind)
  for (const { name, version } of entries) {
    const dir = join(catalog, name, '.claude-plugin')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'plugin.json'), JSON.stringify({ name, version }))
  }
  const file = join(root, 'settings.json')
  const existing = { enabledPlugins: { 'other@fixture': ['^2'] }, futureSetting: { keep: true } }
  await writeFile(file, JSON.stringify(existing))
  const update = spyOn(settings, 'updateSettingsForSource')

  expect(await install(entry)).toEqual({
    success: true, message: '✓ Installed sample (+ 1 dependency). Run /reload-plugins to activate.',
  })
  expect(update).toHaveBeenCalledTimes(1)
  expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
    ...existing, enabledPlugins: { ...existing.enabledPlugins, 'dep@fixture': true, [pluginId]: true },
  })
  const { plugins } = installed.loadInstalledPluginsFromDisk()
  expect(Object.keys(plugins).sort()).toEqual(['dep@fixture', pluginId])
  for (const name of ['dep', 'sample']) {
    const registration = plugins[name + '@fixture']?.[0]
    if (!registration) throw new Error(`Missing registration for ${name}`)
    expect(registration).toMatchObject({ scope: 'user', version: '1.0.0' })
    const manifest = join(registration.installPath, '.claude-plugin', 'plugin.json')
    expect(JSON.parse(await readFile(manifest, 'utf8'))).toMatchObject({ name })
  }
  const loaded = await loader.loadInstalledPluginsForProject(root)
  expect(loaded.errors).toEqual([])
  expect(loaded.enabled.map(plugin => plugin.path).sort()).toEqual(
    entries.map(plugin => join(catalog, plugin.name)).sort(),
  )
})

test('a missing marketplace entry cannot report a successful external install or enable it', async () => {
  const update = spyOn(settings, 'updateSettingsForSource')
  const cache = spyOn(loader, 'cachePlugin').mockRejectedValue(new Error('unexpected download'))

  expect(await install(external)).toEqual({
    success: false, error: 'Plugin "sample@fixture" not found in any configured marketplace',
  })
  expect(update).not.toHaveBeenCalled()
  expect(cache).not.toHaveBeenCalled()
  expect(analytics.logEvent).not.toHaveBeenCalledWith('tengu_plugin_installed', expect.anything())
})

test('a failed download reports the error and keeps the single settings write for the resolved plugin', async () => {
  await writeMarketplace([external], 'directory')
  const update = spyOn(settings, 'updateSettingsForSource')
  const cache = spyOn(loader, 'cachePlugin').mockRejectedValue(new Error('download failed'))
  expect(await install(external)).toEqual({ success: false, error: 'Failed to install: download failed' })
  expect(update).toHaveBeenCalledTimes(1)
  expect(cache).toHaveBeenCalledTimes(1)
  expect(settings.getSettingsForSource('userSettings')?.enabledPlugins).toEqual({ [pluginId]: true })
  expect(installed.loadInstalledPluginsFromDisk().plugins).toEqual({})
  expect(analytics.logEvent).not.toHaveBeenCalledWith('tengu_plugin_installed', expect.anything())
})

test('local source without a marketplace location fails before writing settings', async () => {
  const update = spyOn(settings, 'updateSettingsForSource')
  expect(await install(sample)).toEqual({
    success: false, error: 'Cannot install local plugin "sample" without marketplace install location',
  })
  expect(update).not.toHaveBeenCalled()
})

test('dependency resolution errors never enable or cache the root', async () => {
  const entry = { ...sample, dependencies: ['dep'] }
  await writeMarketplace([entry, { ...dependency, dependencies: ['sample'] }], 'directory')
  const update = spyOn(settings, 'updateSettingsForSource')
  const cache = spyOn(loader, 'cachePlugin')
  expect(await install(entry)).toEqual({
    success: false, error: 'Dependency cycle: sample@fixture → dep@fixture → sample@fixture',
  })
  expect(update).not.toHaveBeenCalled()
  expect(cache).not.toHaveBeenCalled()
})

test.each([
  ['missing', 'Dependency "missing@fixture" (required by sample@fixture) not found. Is the "fixture" marketplace added?'],
  ['dep@other', 'cross-marketplace dependencies are blocked by default'],
])('rejects unavailable dependency %s before settings or caching', async (id, expected) => {
  const entry = { ...sample, dependencies: [id] }
  await writeMarketplace([entry], 'directory')
  const update = spyOn(settings, 'updateSettingsForSource')
  const cache = spyOn(loader, 'cachePlugin')
  expect(await install(entry)).toEqual({ success: false, error: expect.stringContaining(expected) })
  expect(update).not.toHaveBeenCalled()
  expect(cache).not.toHaveBeenCalled()
})

test.each([
  [pluginId, 'Plugin "sample" is blocked by your organization\'s policy and cannot be installed'],
  ['dep@fixture', 'Cannot install "sample": dependency "dep@fixture" is blocked by your organization\'s policy'],
])('policy blocking %s stops installation of the entire closure', async (blocked, error) => {
  const entry = { ...sample, dependencies: ['dep'] }
  await writeMarketplace([entry, dependency], 'directory')
  spyOn(settings, 'getSettingsForSource').mockImplementation(source =>
    source === 'policySettings' ? { enabledPlugins: { [blocked]: false } } : null,
  )
  const update = spyOn(settings, 'updateSettingsForSource')
  const cache = spyOn(loader, 'cachePlugin')
  expect(await install(entry)).toEqual({ success: false, error })
  expect(update).not.toHaveBeenCalled()
  expect(cache).not.toHaveBeenCalled()
})

test('invalid settings preserve the file and return the write failure before caching', async () => {
  await writeMarketplace([sample], 'directory')
  const file = join(root, 'settings.json')
  const malformed = '{"enabledPlugins":'
  await writeFile(file, malformed)
  const cache = spyOn(loader, 'cachePlugin')
  expect(await install(sample)).toEqual({
    success: false, error: `Failed to update settings: Invalid JSON syntax in settings file at ${file}`,
  })
  expect(await readFile(file, 'utf8')).toBe(malformed)
  expect(cache).not.toHaveBeenCalled()
})
