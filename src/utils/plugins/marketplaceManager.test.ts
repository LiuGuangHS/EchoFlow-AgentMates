import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import * as settings from '../settings/settings.js'
import * as addDir from './addDirPluginSettings.js'
import {
  addMarketplaceSource,
  clearMarketplacesCache,
  getDeclaredMarketplaces,
  getMarketplacesCacheDir,
  isStrictMarketplaceCachePath,
  refreshMarketplace,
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
    spyOn(settings, 'getInitialSettings').mockReturnValue({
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

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'marketplace-cache-safe-'))
    originalConfigDir = process.env.CLAUDE_CONFIG_DIR
    originalPluginCacheDir = process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR
    process.env.CLAUDE_CONFIG_DIR = path.join(tempDir, '.claude')
    delete process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR
    clearMarketplacesCache()
  })

  afterEach(async () => {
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
