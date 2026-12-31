import '../../../preload.ts'
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clearRegisteredHooks,
  getRegisteredHooks,
  registerHookCallbacks,
} from '../../bootstrap/state.js'
import { clearBuiltinPlugins, registerBuiltinPlugin } from '../../plugins/builtinPlugins.js'
import { getMatchingHooks } from '../hooks.js'
import { settingsChangeDetector } from '../settings/changeDetector.js'
import { resetSettingsCache } from '../settings/settingsCache.js'
import { clearInstalledPluginsCache } from './installedPluginsManager.js'
import {
  clearPluginHookCache,
  loadPluginHooks,
  pruneRemovedPluginHooks,
  resetHotReloadState,
  setupPluginHookHotReload,
} from './loadPluginHooks.js'
import * as marketplaces from './marketplaceManager.js'
import { clearPluginCache, loadAllPlugins, loadAllPluginsCacheOnly } from './pluginLoader.js'

let config: string
const previousConfig = process.env.CLAUDE_CONFIG_DIR
const previousSync = process.env.CLAUDE_CODE_SYNC_PLUGIN_INSTALL
const previousHooks = getRegisteredHooks()

function clearCaches() {
  clearPluginHookCache()
  clearPluginCache()
  clearInstalledPluginsCache()
  resetSettingsCache()
}

async function enable(...names: string[]) {
  const enabledPlugins = Object.fromEntries(names.map(name => [name + '@builtin', true]))
  await writeFile(join(config, 'settings.json'), JSON.stringify({ enabledPlugins }))
  resetSettingsCache()
}

function registered() {
  return (getRegisteredHooks()?.Stop ?? []).map(matcher =>
    'pluginId' in matcher ? matcher.pluginId : 'callback',
  )
}

beforeEach(async () => {
  config = await mkdtemp(join(tmpdir(), 'plugin-hooks-'))
  process.env.CLAUDE_CONFIG_DIR = config
  delete process.env.CLAUDE_CODE_SYNC_PLUGIN_INSTALL
  clearRegisteredHooks()
  clearCaches()
  for (const name of ['first', 'second']) {
    registerBuiltinPlugin({
      name,
      description: 'Hook fixture',
      defaultEnabled: false,
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'fixture-' + name }] }] },
    })
  }
  await enable('first')
})

afterEach(async () => {
  clearCaches()
  clearBuiltinPlugins()
  clearRegisteredHooks()
  if (previousHooks) registerHookCallbacks(previousHooks)
  if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfig
  if (previousSync === undefined) delete process.env.CLAUDE_CODE_SYNC_PLUGIN_INSTALL
  else process.env.CLAUDE_CODE_SYNC_PLUGIN_INSTALL = previousSync
  await rm(config, { recursive: true, force: true })
})

test('pruning shared roots keeps callbacks and only removes disabled plugins', async () => {
  await loadPluginHooks()
  expect(registered()).toEqual(['first@builtin'])
  await enable('second')
  clearCaches()
  const pruning = pruneRemovedPluginHooks()
  registerHookCallbacks({ Stop: [{ hooks: [{ type: 'callback', callback: async () => ({}) }] }] })
  await pruning
  expect(registered()).toEqual(['callback'])

  await Promise.all([loadPluginHooks(), loadPluginHooks(), pruneRemovedPluginHooks()])
  expect(registered()).toEqual(['callback', 'second@builtin'])
  const matched = await getMatchingHooks(undefined, 'fixture', 'Stop', {
    session_id: 'fixture', cwd: config, transcript_path: join(config, 'unused'),
    hook_event_name: 'Stop', stop_hook_active: false,
  })
  expect(matched.map(match => match.pluginId ?? match.hook.type).sort())
    .toEqual(['callback', 'second@builtin'])

  await enable()
  clearCaches()
  await pruneRemovedPluginHooks()
  expect(registered()).toEqual(['callback'])
  await loadPluginHooks()
  expect(registered()).toEqual(['callback'])
})

test('pruning preserves only the active installation when an ID or root overlaps', async () => {
  await enable('first', 'second')
  await loadPluginHooks()
  registerHookCallbacks({
    Stop: [{
      pluginName: 'second',
      pluginId: 'second@builtin',
      pluginRoot: join(config, 'old'),
      hooks: [{ type: 'command', command: 'old-fixture' }],
    }],
  })
  await enable('second')
  clearCaches()
  await Promise.all([pruneRemovedPluginHooks(), pruneRemovedPluginHooks()])
  expect(getRegisteredHooks()?.Stop).toEqual([
    expect.objectContaining({ pluginId: 'second@builtin', pluginRoot: 'builtin' }),
  ])
})

test('an invalidated startup load cannot register hooks after an empty reload', async () => {
  const gate = Promise.withResolvers<marketplaces.KnownMarketplacesConfig>()
  using read = spyOn(marketplaces, 'loadKnownMarketplacesConfigSafe').mockReturnValueOnce(gate.promise)
  const startup = loadPluginHooks()
  try {
    expect(loadPluginHooks()).toBe(startup)
    expect(read).toHaveBeenCalledTimes(1)
    await enable()
    clearCaches()
    await pruneRemovedPluginHooks()
    expect(read).toHaveBeenCalledTimes(1)
    await loadPluginHooks()
    expect(registered()).toEqual([])
  } finally {
    gate.resolve({})
    await startup
  }
  expect(registered()).toEqual([])
})

test.each(['fulfilled', 'rejected'])(
  'a full load overtaking a %s prune supplies the active enabled set',
  async outcome => {
    await loadPluginHooks()
    clearCaches()
    const gate = Promise.withResolvers<marketplaces.KnownMarketplacesConfig>()
    using read = spyOn(marketplaces, 'loadKnownMarketplacesConfigSafe').mockReturnValueOnce(gate.promise)
    const pruning = pruneRemovedPluginHooks()
    try {
      await enable()
      expect((await loadAllPlugins()).enabled).toEqual([])
      expect(registered()).toEqual(['first@builtin'])
    } finally {
      if (outcome === 'rejected') gate.reject(new Error('superseded scan'))
      else gate.resolve({})
      await pruning
    }
    expect(registered()).toEqual([])
    expect(read).toHaveBeenCalledTimes(2)
  },
)

test('hook readers use a promoted full snapshot even after a cached startup read', async () => {
  await loadPluginHooks()
  await enable('second')
  await loadAllPlugins()
  await Promise.all([loadPluginHooks(), loadPluginHooks()])
  expect(registered()).toEqual(['second@builtin'])
})

test('a failed scan is shared by concurrent readers and the next explicit load recovers', async () => {
  await loadPluginHooks()
  await enable('first', 'second')
  clearCaches()
  const failure = new Error('fixture scan failed')
  using read = spyOn(marketplaces, 'loadKnownMarketplacesConfigSafe').mockRejectedValueOnce(failure)
  const failed = loadPluginHooks()
  expect(loadPluginHooks()).toBe(failed)
  await expect(failed).rejects.toBe(failure)
  expect(read).toHaveBeenCalledTimes(1)
  expect(registered()).toEqual(['first@builtin'])
  await Promise.all([loadPluginHooks(), loadPluginHooks()])
  expect(read).toHaveBeenCalledTimes(2)
  expect(registered()).toEqual(['first@builtin', 'second@builtin'])
})

test('a failed prune can use the next successful scan without re-adding hooks', async () => {
  await loadPluginHooks()
  clearCaches()
  const failure = new Error('fixture prune failed')
  using read = spyOn(marketplaces, 'loadKnownMarketplacesConfigSafe').mockRejectedValueOnce(failure)
  await expect(pruneRemovedPluginHooks()).rejects.toBe(failure)
  expect(registered()).toEqual(['first@builtin'])
  await enable('second')
  const fresh = loadAllPluginsCacheOnly()
  await Promise.all([pruneRemovedPluginHooks(), pruneRemovedPluginHooks()])
  expect((await fresh).enabled.map(plugin => plugin.source)).toEqual(['second@builtin'])
  expect(read).toHaveBeenCalledTimes(2)
  expect(registered()).toEqual([])
})

test('an older rejected scan cannot evict a newer registration', async () => {
  const gate = Promise.withResolvers<marketplaces.KnownMarketplacesConfig>()
  using read = spyOn(marketplaces, 'loadKnownMarketplacesConfigSafe').mockReturnValueOnce(gate.promise)
  const earlier = loadPluginHooks()
  try {
    await enable('second')
    clearCaches()
    await loadPluginHooks()
  } finally {
    gate.reject(new Error('old scan'))
    await expect(earlier).rejects.toThrow('old scan')
  }
  await loadPluginHooks()
  expect(read).toHaveBeenCalledTimes(2)
  expect(registered()).toEqual(['second@builtin'])
})

test('a failed policy reload can recover on the next notification of the same settings', async () => {
  using subscribe = spyOn(settingsChangeDetector, 'subscribe')
  setupPluginHookHotReload()
  try {
    await enable('second')
    const failure = new Error('fixture policy scan failed')
    using read = spyOn(marketplaces, 'loadKnownMarketplacesConfigSafe').mockRejectedValueOnce(failure)
    settingsChangeDetector.notifyChange('policySettings')
    await expect(loadPluginHooks()).rejects.toBe(failure)
    settingsChangeDetector.notifyChange('policySettings')
    expect(read).toHaveBeenCalledTimes(2)
    await loadPluginHooks()
    expect(registered()).toEqual(['second@builtin'])
    settingsChangeDetector.notifyChange('policySettings')
    expect(read).toHaveBeenCalledTimes(2)
  } finally {
    const subscription = subscribe.mock.results[0]
    if (subscription?.type === 'return') subscription.value()
    resetHotReloadState()
  }
})
