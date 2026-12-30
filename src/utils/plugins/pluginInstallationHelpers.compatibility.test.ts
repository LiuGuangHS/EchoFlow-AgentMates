import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setCwdState } from '../../bootstrap/state.js'
import * as analytics from '../../services/analytics/index.js'
import { canonicalId, legacyId, releasedConnectorFixture } from '../../services/connectors/fixtures/releasedConnector.js'
import { installPluginOp } from '../../services/plugins/pluginOperations.js'
import * as marketplace from './marketplaceManager.js'
import { cacheAndRegisterPlugin, installPluginFromMarketplace } from './pluginInstallationHelpers.js'
import { copyPluginToVersionedCache, getPluginCachePath, getVersionedCachePath } from './pluginLoader.js'
import * as policy from './pluginPolicy.js'
import { installSelectedPlugins } from './pluginStartupCheck.js'
import { extractZipToDirectory } from './zipCache.js'

describe('shared plugin installation', () => {
  let fixture: Awaited<ReturnType<typeof releasedConnectorFixture>>
  beforeEach(async () => { fixture = await releasedConnectorFixture() })
  afterEach(async () => { await fixture?.cleanup() })

  test('selected install binds the project registration to the settings root after a working directory change', async () => {
    const { config, files, readJson } = fixture
    const original = dirname(config)
    setCwdState(fixture.plugin)
    const result = await installSelectedPlugins([canonicalId], undefined, 'project')
    expect(result.failed).toEqual([])
    expect((await readJson(join(original, '.claude', 'settings.json'))).enabledPlugins[canonicalId]).toBe(true)
    const entries = (await readJson(files.installed)).plugins[canonicalId]
    expect(entries).toContainEqual(expect.objectContaining({ scope: 'project', projectPath: original }))
    expect(entries).not.toContainEqual(expect.objectContaining({ projectPath: fixture.plugin }))
  })

  test('selected install preserves concurrent settings and only enables the requested plugin', async () => {
    const { files, readJson } = fixture
    const latest = { enabledPlugins: { [legacyId]: false, 'new@fixture': true }, futureSettings: { keep: 'new' } }
    const result = await installSelectedPlugins([canonicalId], () => {
      writeFileSync(files.settings, JSON.stringify(latest))
    })
    expect(result).toEqual({ installed: [canonicalId], failed: [] })
    expect(await readJson(files.settings)).toEqual({
      ...latest, enabledPlugins: { ...latest.enabledPlugins, [canonicalId]: true },
    })
  })

  test.each(['policy', 'settings'])('selected install reports %s refusal without rewriting the live registration', async kind => {
    const { files, readJson, resetCaches } = fixture
    const before = await readJson(files.installed)
    if (kind === 'settings') await writeFile(files.settings, '{')
    const settings = await readFile(files.settings)
    resetCaches()
    const blocked = spyOn(policy, 'isPluginBlockedByPolicy').mockReturnValue(kind === 'policy')
    try {
      const result = await installSelectedPlugins([canonicalId])
      expect(result.installed).toEqual([])
      expect(result.failed).toMatchObject([{ name: canonicalId, error: expect.any(String) }])
      expect(await readJson(files.installed)).toEqual(before)
      expect(await readFile(files.settings)).toEqual(settings)
    } finally {
      blocked.mockRestore()
    }
  })

  test('cache publication preserves an installed directory when preparing a ZIP for a new scope', async () => {
    const { files, readJson, plugin, userEntry } = fixture
    const entry = (await readJson(files.market)).plugins[0]
    const previous = process.env.CLAUDE_CODE_PLUGIN_USE_ZIP_CACHE
    process.env.CLAUDE_CODE_PLUGIN_USE_ZIP_CACHE = '1'
    try {
      const zip = await cacheAndRegisterPlugin(canonicalId, entry, 'project', dirname(fixture.config), plugin)
      expect(zip).toBe(userEntry.installPath + '.zip')
      const target = join(fixture.config, 'extracted')
      await extractZipToDirectory(zip, target)
      const skill = 'skills/office-feishu/SKILL.md'
      expect(await readFile(join(target, skill))).toEqual(await readFile(files.skill))
      expect(await readFile(join(userEntry.installPath, skill))).toEqual(await readFile(files.skill))
      expect((await readJson(files.installed)).plugins[canonicalId][0]).toEqual(userEntry)
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CODE_PLUGIN_USE_ZIP_CACHE
      else process.env.CLAUDE_CODE_PLUGIN_USE_ZIP_CACHE = previous
    }
  })

  test('cache publication keeps the legacy sibling and other marketplace versions with the same name', async () => {
    const { files, json, readJson, plugin, projectEntry } = fixture
    const entry = (await readJson(files.market)).plugins[0]
    const sibling = join(getPluginCachePath(), entry.name, 'legacy.json')
    const otherVersion = join(getPluginCachePath(), entry.name, 'another', '1', 'plugin.json')
    await json(sibling, { keep: true })
    await json(otherVersion, { name: 'another', version: '1' })
    const published = await cacheAndRegisterPlugin(canonicalId, entry, 'user', undefined, plugin)
    expect(published).toBe(fixture.userEntry.installPath)
    expect(await readJson(sibling)).toEqual({ keep: true })
    expect(await readJson(otherVersion)).toEqual({ name: 'another', version: '1' })
    expect((await readJson(files.installed)).plugins[canonicalId][1]).toEqual(projectEntry)
  })

  test('cache publication leaves the live version readable when registry validation fails', async () => {
    const { files, json, readJson, plugin, userEntry } = fixture
    const entry = (await readJson(files.market)).plugins[0]
    const skill = join(userEntry.installPath, 'skills/office-feishu/SKILL.md')
    const original = await readFile(skill)
    const future = { version: 3, plugins: { [canonicalId]: [userEntry] } }
    await json(files.installed, future)
    await writeFile(files.skill, 'Other payload, same version')
    await expect(cacheAndRegisterPlugin(canonicalId, entry, 'user', undefined, plugin)).rejects.toThrow()
    expect(await readJson(files.installed)).toEqual(future)
    expect(await readFile(skill)).toEqual(original)
  })

  test('cache publication cleans a staged plugin with an invalid manifest', async () => {
    const { files, readJson, plugin } = fixture
    const entry = (await readJson(files.market)).plugins[0]
    const before = await readdir(getPluginCachePath())
    await writeFile(files.manifest, '{')
    await expect(cacheAndRegisterPlugin(canonicalId, entry, 'user', undefined, plugin)).rejects.toThrow('corrupt manifest')
    expect(await readdir(getPluginCachePath())).toEqual(before)
  })

  test.each(['.', '..'])('cache publication rejects an ambiguous %s version without rebinding the installation', async version => {
    const { files, readJson, json, plugin } = fixture
    const entry = (await readJson(files.market)).plugins[0]
    const previous = await readFile(files.installed)
    await json(files.manifest, { ...await readJson(files.manifest), version })
    await expect(cacheAndRegisterPlugin(canonicalId, entry, 'user', undefined, plugin)).rejects.toThrow()
    expect(await readFile(files.installed)).toEqual(previous)
  })

  test('cache publication rejects an unreadable ZIP without changing the source or registration', async () => {
    const { files, readJson, plugin, userEntry } = fixture
    const entry = (await readJson(files.market)).plugins[0]
    const previous = await readFile(files.installed)
    const zip = userEntry.installPath + '.zip'
    await writeFile(zip, 'truncated')
    const priorMode = process.env.CLAUDE_CODE_PLUGIN_USE_ZIP_CACHE
    process.env.CLAUDE_CODE_PLUGIN_USE_ZIP_CACHE = '1'
    try {
      await expect(cacheAndRegisterPlugin(canonicalId, entry, 'user', undefined, plugin)).rejects.toThrow()
      expect(await readFile(files.installed)).toEqual(previous)
      expect(await readFile(zip, 'utf8')).toBe('truncated')
      expect(await readFile(join(userEntry.installPath, 'skills/office-feishu/SKILL.md'))).toEqual(await readFile(files.skill))
    } finally {
      if (priorMode === undefined) delete process.env.CLAUDE_CODE_PLUGIN_USE_ZIP_CACHE
      else process.env.CLAUDE_CODE_PLUGIN_USE_ZIP_CACHE = priorMode
    }
  })

  test('cache publication never exposes a partial version when copying fails', async () => {
    const missing = join(fixture.config, 'missing-source')
    const version = '2.0.0'
    const destination = getVersionedCachePath(canonicalId, version)
    await expect(copyPluginToVersionedCache(missing, canonicalId, version)).rejects.toThrow()
    await expect(readdir(destination)).rejects.toMatchObject({ code: 'ENOENT' })
    const installed = await copyPluginToVersionedCache(fixture.plugin, canonicalId, version)
    expect(installed).toBe(destination)
    expect(await readFile(join(installed, 'skills/office-feishu/SKILL.md'))).toEqual(await readFile(fixture.files.skill))
  })

  test.each(['user', 'project'] as const)('%s install preserves concurrent choices during dependency lookup', async scope => {
    const { files, json, readJson } = fixture
    const market = await readJson(files.market)
    const manifest = { name: 'fixture-root', version: '1.0.0', dependencies: ['office-feishu', 'pinned'] }
    const entry = { ...manifest, source: './plugins/fixture-root', strict: true }
    const pluginId = 'fixture-root@echoflow-connectors'
    const pinnedId = 'pinned@echoflow-connectors'
    await json(join(fixture.marketplace, entry.source, '.claude-plugin', 'plugin.json'), manifest)
    await json(files.market, { ...market, plugins: [...market.plugins, entry] })

    const projectFile = join(dirname(fixture.config), '.claude', 'settings.json')
    await json(projectFile, { futureProject: true })
    const target = scope === 'user' ? files.settings : projectFile
    const other = scope === 'user' ? projectFile : files.settings
    const untouched = await readJson(other)
    const settings = await readJson(target)
    await json(target, {
      ...settings,
      enabledPlugins: { [canonicalId]: false, [legacyId]: true, [pinnedId]: ['1.0.0'], 'default@builtin': false },
    })
    fixture.resetCaches()

    // A second writer clears an override and updates a previously enabled dependency.
    const latest = {
      ...settings,
      futureSettings: { keep: true, added: 42 },
      enabledPlugins: { [canonicalId]: false, [legacyId]: false, [pinnedId]: ['2.0.0'], 'new@fixture': true },
    }
    const lookup = marketplace.getPluginById
    const loading = spyOn(marketplace, 'getPluginById').mockImplementation(async id => {
      const info = await lookup(id)
      if (id === canonicalId) await json(target, latest)
      return info
    })
    const telemetry = spyOn(analytics, 'logEvent').mockImplementation(() => {})
    try {
      const result = scope === 'user'
        ? await installPluginOp(pluginId, scope)
        : await installPluginFromMarketplace({ pluginId, entry, marketplaceName: market.name, scope })
      expect(result).toMatchObject({ success: true })
      expect(await readJson(target)).toEqual({
        ...latest,
        enabledPlugins: { ...latest.enabledPlugins, [canonicalId]: true, [pluginId]: true },
      })
      expect(await readJson(other)).toEqual(untouched)
    } finally {
      telemetry.mockRestore()
      loading.mockRestore()
    }
  })
})
