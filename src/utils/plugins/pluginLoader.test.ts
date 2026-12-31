import '../../../preload.ts'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getInlinePlugins, setInlinePlugins } from '../../bootstrap/state.js'
import { getPluginErrorMessage, type PluginError } from '../../types/plugin.js'
import { getInitialSettings } from '../settings/settings.js'
import { getPluginSettingsBase, resetSettingsCache } from '../settings/settingsCache.js'
import { clearInstalledPluginsCache } from './installedPluginsManager.js'
import * as marketplaces from './marketplaceManager.js'
import {
  clearPluginCache,
  createPluginFromPath,
  loadAllPlugins,
  loadAllPluginsCacheOnly,
} from './pluginLoader.js'

test('workflow discovery keeps valid manifest paths and identifies a missing workflow', async () => {
  const root = await mkdtemp(join(tmpdir(), 'plugin-workflow-'))
  try {
    await mkdir(join(root, '.claude-plugin'))
    await mkdir(join(root, 'review'))
    await writeFile(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({
      name: 'sample', workflows: ['./missing', './review'],
    }))
    const { plugin, errors } = await createPluginFromPath(root, 'sample@fixture', true, 'sample')
    const missing: PluginError = {
      type: 'path-not-found', source: 'sample@fixture', plugin: 'sample',
      path: join(root, 'missing'), component: 'workflows',
    }
    expect(plugin.workflowsPaths).toEqual([join(root, 'review')])
    expect(errors).toEqual([missing])
    expect(errors.map(getPluginErrorMessage)).toEqual([`Path not found: ${missing.path} (workflows)`])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

describe('plugin load cache', () => {
  let root: string
  let previousConfig: string | undefined
  let previousSync: string | undefined
  let previousPlugins: string[]

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'plugin-load-'))
    previousConfig = process.env.CLAUDE_CONFIG_DIR
    previousSync = process.env.CLAUDE_CODE_SYNC_PLUGIN_INSTALL
    previousPlugins = getInlinePlugins()
    process.env.CLAUDE_CONFIG_DIR = root
    delete process.env.CLAUDE_CODE_SYNC_PLUGIN_INSTALL
    clearInstalledPluginsCache()
    clearPluginCache()
    resetSettingsCache()
    for (const name of ['earlier', 'current']) {
      const dir = join(root, name)
      await mkdir(join(dir, '.claude-plugin'), { recursive: true })
      await writeFile(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name }))
      await writeFile(join(dir, 'settings.json'), JSON.stringify({ agent: name }))
    }
    setInlinePlugins([join(root, 'earlier')])
  })

  afterEach(async () => {
    setInlinePlugins(previousPlugins)
    clearInstalledPluginsCache()
    clearPluginCache()
    resetSettingsCache()
    if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfig
    if (previousSync === undefined) delete process.env.CLAUDE_CODE_SYNC_PLUGIN_INSTALL
    else process.env.CLAUDE_CODE_SYNC_PLUGIN_INSTALL = previousSync
    await rm(root, { recursive: true, force: true })
  })

  test.each(['invalidated full', 'invalidated cache-only', 'superseded cache-only'])(
    'a late %s load cannot replace the current plugins or their settings',
    async scenario => {
      const release = Promise.withResolvers<void>()
      using read = spyOn(marketplaces, 'loadKnownMarketplacesConfigSafe')
        .mockImplementationOnce(async () => {
          await release.promise
          return {}
        })
      const earlier = scenario === 'invalidated full'
        ? loadAllPlugins()
        : loadAllPluginsCacheOnly()
      try {
        expect(read).toHaveBeenCalledTimes(1)
        if (scenario !== 'superseded cache-only') clearPluginCache()
        setInlinePlugins([join(root, 'current')])
        const current = scenario === 'invalidated cache-only'
          ? await loadAllPluginsCacheOnly()
          : await loadAllPlugins()
        expect(current.enabled.map(plugin => plugin.name)).toEqual(['current'])
        expect(await loadAllPluginsCacheOnly()).toBe(current)
        expect(getInitialSettings().agent).toBe('current')

        release.resolve()
        expect((await earlier).enabled.map(plugin => plugin.name)).toEqual(['earlier'])
        expect(await loadAllPluginsCacheOnly()).toBe(current)
        expect(getPluginSettingsBase()).toEqual({ agent: 'current' })
        expect(getInitialSettings().agent).toBe('current')
      } finally {
        release.resolve()
        await earlier
      }
    },
  )

  test('synchronous installation shares the full load with cache-only callers', async () => {
    process.env.CLAUDE_CODE_SYNC_PLUGIN_INSTALL = '1'
    const cached = loadAllPluginsCacheOnly()
    const full = await loadAllPlugins()
    expect(await cached).toBe(full)
    expect(getInitialSettings().agent).toBe('earlier')
  })

  test('a rejected synchronous load releases both caches for the next explicit read', async () => {
    process.env.CLAUDE_CODE_SYNC_PLUGIN_INSTALL = '1'
    const failure = new Error('fixture scan failed')
    using read = spyOn(marketplaces, 'loadKnownMarketplacesConfigSafe').mockRejectedValueOnce(failure)
    await expect(loadAllPluginsCacheOnly()).rejects.toBe(failure)
    expect(read).toHaveBeenCalledTimes(1)
    const recovered = await loadAllPluginsCacheOnly()
    expect(await loadAllPlugins()).toBe(recovered)
    expect(read).toHaveBeenCalledTimes(2)
    expect(getInitialSettings().agent).toBe('earlier')
  })

  test('a full load drops the last cache-only plugin setting from merged settings', async () => {
    await loadAllPluginsCacheOnly()
    expect(getInitialSettings().agent).toBe('earlier')
    await rm(join(root, 'earlier', 'settings.json'))
    const current = await loadAllPlugins()
    expect(current.enabled.map(plugin => plugin.name)).toEqual(['earlier'])
    expect(getPluginSettingsBase()).toBeUndefined()
    expect(getInitialSettings().agent).toBeUndefined()
  })
})
