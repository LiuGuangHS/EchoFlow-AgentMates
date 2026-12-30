import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { cp, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { uninstallPluginOp } from '../plugins/pluginOperations.js'
import { getConnectorDefinition } from './catalog.js'
import { REMOTE_RECIPES } from './remoteCatalog.js'
import { loadAllPlugins, loadAllPluginsCacheOnly, loadInstalledPluginsForProject } from '../../utils/plugins/pluginLoader.js'
import { migrateFromEnabledPlugins } from '../../utils/plugins/installedPluginsManager.js'
import { cleanupSessionPluginCache, createZipFromDirectory } from '../../utils/plugins/zipCache.js'
import { installConnectorPlugin, isConnectorPluginReady, removeConnectorPlugin, resolveConnectorPluginDefinition, setConnectorPluginEnabled } from './pluginBridge.js'
import { canonicalId, legacyId, releasedConnectorFixture, releasedFeishu } from './fixtures/releasedConnector.js'

test('native, remote and skill catalogs retain the published v0.7.4 namespace', () => {
  expect(getConnectorDefinition('feishu')?.pluginId).toBe('office-feishu@echoflow-connectors')
  expect(getConnectorDefinition('context7')?.pluginId).toBe('office-context7@echoflow-connectors')
  expect(REMOTE_RECIPES.find(item => item.id === 'context7')?.pluginId).toBe('office-context7@echoflow-connectors')
  expect(getConnectorDefinition('remotion')?.pluginId).toBe('office-remotion@echoflow-connectors')
})

describe('released connector bridge compatibility', () => {
  let f: Awaited<ReturnType<typeof releasedConnectorFixture>>
  beforeEach(async () => { f = await releasedConnectorFixture() })
  afterEach(async () => { await f?.cleanup() })

  test.each(['install', 'enable', 'revoke', 'remove'])('%s preserves concurrent plugin choices and defaults', async action => {
    if (action === 'revoke') await f.useLegacy()
    const id = action === 'revoke' ? legacyId : canonicalId
    const settings = await f.readJson(f.files.settings)
    const initial = {
      [id]: action !== 'enable',
      'other@fixture': true,
      'default@fixture': false,
      'versioned@fixture': ['1.0.0'],
    }
    await f.json(f.files.settings, { ...settings, enabledPlugins: initial })
    f.resetCaches()
    const definition = await resolveConnectorPluginDefinition(releasedFeishu)
    expect(definition.pluginId).toBe(id)

    // Another writer changes its selection after resolution and clears an override.
    const otherChoices = {
      'other@fixture': false,
      'versioned@fixture': ['2.0.0'],
      'new@fixture': false,
    }
    const latest = { ...settings, futureSettings: { keep: true, added: 42 } }
    await f.json(f.files.settings, { ...latest, enabledPlugins: { [id]: initial[id], ...otherChoices } })

    if (action === 'install') await installConnectorPlugin(definition, f.installation)
    else if (action === 'remove') await removeConnectorPlugin(definition)
    else await setConnectorPluginEnabled(definition, action === 'enable')

    expect(await f.readJson(f.files.settings)).toEqual({
      ...latest,
      enabledPlugins: action === 'remove' ? otherChoices : { ...otherChoices, [id]: action === 'enable' },
    })
  })

  test('discovers a preinstalled v0.7.4 plugin without rewriting its records, then disables and re-enables it', async () => {
    const before = await f.snapshot()
    const loaded = await loadAllPluginsCacheOnly()
    expect(loaded.enabled.some(plugin => plugin.source === canonicalId)).toBe(true)
    expect(await isConnectorPluginReady(releasedFeishu)).toBe(true)
    expect(await f.snapshot()).toEqual(before)
    await setConnectorPluginEnabled(releasedFeishu, false)
    expect((await f.readJson(f.files.settings)).enabledPlugins[canonicalId]).toBe(false)
    expect(await isConnectorPluginReady(releasedFeishu)).toBe(false)
    await setConnectorPluginEnabled(releasedFeishu, true)
    expect(await isConnectorPluginReady(releasedFeishu)).toBe(true)
    expect((await f.readJson(f.files.settings)).futureSettings).toEqual({ keep: true })
  })

  test('binds a registered managed legacy installation without moving options, secrets or registry records', async () => {
    await f.useLegacy()
    const before = await f.snapshot()
    const resolved = await resolveConnectorPluginDefinition(getConnectorDefinition('feishu')!)
    expect(resolved.pluginId).toBe(legacyId)
    expect(await isConnectorPluginReady(resolved)).toBe(true)
    expect(await f.snapshot()).toEqual(before)
    await setConnectorPluginEnabled(resolved, false)
    await setConnectorPluginEnabled(resolved, true)
    expect((await f.readJson(f.files.settings)).enabledPlugins).toEqual({ [legacyId]: true })
    expect((await f.readJson(f.files.settings)).pluginConfigs).toEqual(JSON.parse(before[0]!).pluginConfigs)
    expect(await readFile(f.files.credentials, 'utf8')).toBe(before[before.length - 1])
  })

  test('adds a catalog connector to a proven legacy marketplace without rewriting the registration', async () => {
    await f.useLegacy()
    const beforeKnown = await readFile(f.files.known, 'utf8')
    const credentials = await readFile(f.files.credentials, 'utf8')
    const remote = getConnectorDefinition('context7')!
    const resolved = await resolveConnectorPluginDefinition(remote)
    expect(resolved.pluginId).toBe('office-context7@haha-connectors')
    await installConnectorPlugin(resolved, { directory: join(f.root, 'remote', 'context7', '1.0.0'), command: '', args: [], env: {} })
    await setConnectorPluginEnabled(resolved, true)
    expect(await isConnectorPluginReady(resolved)).toBe(true)
    expect(await readFile(f.files.known, 'utf8')).toBe(beforeKnown)
    expect((await f.readJson(f.files.market)).name).toBe('haha-connectors')
    expect(await readFile(f.files.credentials, 'utf8')).toBe(credentials)
  })

  test.each(['missing', 'external', 'other-install-location'])('requires both directory registration and source proof for a legacy identity (%s)', async proof => {
    if (proof !== 'missing') {
      const external = join(f.config, 'external-marketplace')
      await f.json(f.files.known, { 'echoflow-connectors': f.registration, 'haha-connectors': {
        ...f.registration, installLocation: external,
        source: { source: 'directory', path: proof === 'external' ? external : f.marketplace },
      } })
      f.resetCaches()
    }
    const before = await f.snapshot()
    await expect(resolveConnectorPluginDefinition({ ...releasedFeishu, pluginId: legacyId })).rejects.toThrow('Unverified legacy')
    expect(await f.snapshot()).toEqual(before)
  })

  async function coexist(legacyEnabled: boolean) {
    await f.json(f.files.known, { 'echoflow-connectors': f.registration, 'haha-connectors': f.registration })
    const installed = await f.readJson(f.files.installed)
    const legacyCache = join(f.config, 'plugins', 'cache', 'haha-connectors', 'office-feishu', '1.0.95-connector.1')
    await cp(f.plugin, legacyCache, { recursive: true })
    installed.plugins[legacyId] = [{ ...f.userEntry, installPath: legacyCache }]
    await f.json(f.files.installed, installed)
    const settings = await f.readJson(f.files.settings)
    settings.enabledPlugins = { [canonicalId]: !legacyEnabled, [legacyId]: legacyEnabled }
    await f.json(f.files.settings, settings)
    f.resetCaches()
    return settings
  }

  test.each([false, true])('managed aliases preserve false values on reads and both detach on disable (legacy enabled: %s)', async legacyEnabled => {
    const settings = await coexist(legacyEnabled)
    const before = await f.snapshot()
    const credentialsBefore = await readFile(f.files.credentials, 'utf8')
    await isConnectorPluginReady(getConnectorDefinition('feishu')!)
    expect(await f.snapshot()).toEqual(before)
    await setConnectorPluginEnabled(getConnectorDefinition('feishu')!, false)
    expect((await f.readJson(f.files.settings)).enabledPlugins).toEqual({ [canonicalId]: false, [legacyId]: false })
    expect((await loadAllPluginsCacheOnly()).enabled.filter(plugin => [canonicalId, legacyId].includes(plugin.source))).toHaveLength(0)
    await setConnectorPluginEnabled(getConnectorDefinition('feishu')!, true)
    expect((await loadAllPluginsCacheOnly()).enabled.filter(plugin => [canonicalId, legacyId].includes(plugin.source))).toHaveLength(1)
    expect(await readFile(f.files.credentials, 'utf8')).toBe(credentialsBefore)
    expect((await f.readJson(f.files.settings)).pluginConfigs).toEqual(settings.pluginConfigs)
  })

  test('readiness counts an enabled project-only managed alias without writing a user override', async () => {
    await f.json(f.files.known, { 'echoflow-connectors': f.registration, 'haha-connectors': f.registration })
    const home = dirname(f.config)
    const legacyCache = join(f.config, 'plugins', 'cache', 'haha-connectors', 'office-feishu', '1.0.95-connector.1')
    await cp(f.plugin, legacyCache, { recursive: true })
    const installed = await f.readJson(f.files.installed)
    installed.plugins[legacyId] = [{ ...f.projectEntry, projectPath: home, installPath: legacyCache }]
    await f.json(f.files.installed, installed)
    await f.json(join(home, '.claude', 'settings.json'), { enabledPlugins: { [legacyId]: true } })
    f.resetCaches()
    expect((await loadAllPluginsCacheOnly()).enabled.filter(plugin => [canonicalId, legacyId].includes(plugin.source))).toHaveLength(2)
    const before = await f.snapshot()
    expect(await isConnectorPluginReady(releasedFeishu)).toBe(false)
    expect(await f.snapshot()).toEqual(before)
  })

  test.each(['future', 'invalid'])('startup sync refuses an existing %s registry without changing records or cache', async kind => {
    const installed = await f.readJson(f.files.installed)
    if (kind === 'future') installed.version = 3
    else installed.plugins[canonicalId][0].installPath = false
    await f.json(f.files.installed, installed)
    f.resetCaches()
    const before = await f.snapshot()
    const manifest = await readFile(join(f.plugin, '.claude-plugin', 'plugin.json'), 'utf8')

    await expect(migrateFromEnabledPlugins()).rejects.toThrow()

    expect(await f.snapshot()).toEqual(before)
    expect(await readFile(join(f.plugin, '.claude-plugin', 'plugin.json'), 'utf8')).toBe(manifest)
  })

  test('startup sync preserves registry extensions when adding a known enabled plugin', async () => {
    const installed = await f.readJson(f.files.installed)
    installed.plugins[canonicalId] = []
    await f.json(f.files.installed, installed)
    f.resetCaches()

    await migrateFromEnabledPlugins()

    const saved = await f.readJson(f.files.installed)
    expect(saved.futureRegistry).toEqual(installed.futureRegistry)
    expect(saved.plugins[canonicalId]?.length).toBeGreaterThan(0)
    expect(saved.plugins[canonicalId][0].installPath).toBe(f.userEntry.installPath)
  })

  test.each(['empty', 'marker', 'other marketplace'])('startup sync skips a cache containing only %s', async kind => {
    const market = await f.readJson(f.files.market)
    market.plugins[0].source = { source: 'github', repo: 'fixture/office-feishu' }
    const flat = join(f.config, 'plugins', 'cache', 'office-feishu')
    const versioned = f.userEntry.installPath
    await rename(versioned, join(f.config, 'displaced'))
    if (kind === 'other marketplace') {
      await cp(f.plugin, join(flat, 'different', '1.2.3'), { recursive: true })
    } else {
      await mkdir(versioned)
      if (kind === 'marker') await writeFile(join(versioned, '.orphaned_at'), '0')
    }
    await f.json(f.files.market, market)
    await f.json(f.files.installed, { version: 2, plugins: {} })
    f.resetCaches()
    await migrateFromEnabledPlugins()
    expect((await f.readJson(f.files.installed)).plugins).toEqual({})
    const loaded = await loadAllPluginsCacheOnly()
    expect(loaded.enabled.some(plugin => plugin.source === canonicalId)).toBe(false)
  })

  test('connector replacement at the same release version updates the executable seen by both loaders', async () => {
    const oldSkill = join(f.projectEntry.installPath, 'skills/office-feishu/SKILL.md')
    const original = await readFile(oldSkill)
    let previous = f.userEntry.installPath
    for (const command of ['first-cli', 'next-cli']) {
      const installation = { ...f.installation, command: join(f.config, command) }
      await installConnectorPlugin(releasedFeishu, installation)
      await setConnectorPluginEnabled(releasedFeishu, true)
      const expected = await readFile(f.files.skill, 'utf8')
      expect(expected).toContain(installation.command)
      const installs = (await f.readJson(f.files.installed)).plugins[canonicalId]
      const current = installs.find((item: { scope: string }) => item.scope === 'user')
      for (const load of [loadAllPluginsCacheOnly, loadAllPlugins]) {
        f.resetCaches()
        const active = (await load()).enabled.find(plugin => plugin.source === canonicalId)
        expect(active).toBeDefined()
        expect(await readFile(join(active!.path, 'skills/office-feishu/SKILL.md'), 'utf8')).toBe(expected)
      }
      expect(await readFile(join(current.installPath, 'skills/office-feishu/SKILL.md'), 'utf8')).toBe(expected)
      expect(current.installPath).not.toBe(previous)
      expect(installs).toContainEqual(f.projectEntry)
      expect(await readFile(oldSkill)).toEqual(original)
      previous = current.installPath
    }
  })

  test('connector replacement retains the BOM catalog extension across install and removal', async () => {
    await f.json(f.files.installed, { version: 2, plugins: { [canonicalId]: [f.userEntry] } })
    const catalog = await readFile(f.files.market, 'utf8')
    const withExtension = '\uFEFF' + catalog.replace('{', '{"futureId":9007199254740993,')
    await writeFile(f.files.market, withExtension)
    await installConnectorPlugin(releasedFeishu, f.installation)
    expect(await readFile(f.files.market, 'utf8')).toContain('9007199254740993')
    await removeConnectorPlugin(releasedFeishu)
    expect(await readFile(f.files.market, 'utf8')).toContain('9007199254740993')
    expect((await f.readJson(f.files.market)).plugins).toEqual([])
    expect(await readFile(f.files.skill).catch(error => error.code)).toBe('ENOENT')
  })

  test.each(['invalid bytes', 'duplicate key'])('connector replacement refuses %s without changing any originals', async kind => {
    const catalog = await readFile(f.files.market, 'utf8')
    const addition = kind === 'invalid bytes' ? '"future":"\xff",' : '"plugins":[],'
    await writeFile(f.files.market, Buffer.from(catalog.replace('{', '{' + addition), 'latin1'))
    const before = await f.snapshot()
    await expect(installConnectorPlugin(releasedFeishu, f.installation)).rejects.toThrow()
    expect(await f.snapshot()).toEqual(before)
  })

  async function withExternalZip(run: (archive: string) => Promise<void>) {
    const previous = process.env.CLAUDE_CODE_PLUGIN_USE_ZIP_CACHE
    process.env.CLAUDE_CODE_PLUGIN_USE_ZIP_CACHE = '1'
    try {
      const archive = f.userEntry.installPath + '.zip'
      const market = await f.readJson(f.files.market)
      market.plugins[0].source = { source: 'pip', package: 'fixture' }
      await f.json(f.files.market, market)
      await f.json(f.files.installed, { version: 2, plugins: { [canonicalId]: [{ ...f.userEntry, installPath: archive }] } })
      await run(archive)
    } finally {
      await cleanupSessionPluginCache()
      if (previous === undefined) delete process.env.CLAUDE_CODE_PLUGIN_USE_ZIP_CACHE
      else process.env.CLAUDE_CODE_PLUGIN_USE_ZIP_CACHE = previous
    }
  }

  test.each(['startup', 'refresh'])('ZIP replacement isolates the previous extraction on %s', async mode => {
    await withExternalZip(async archive => {
      const load = async () => {
        f.resetCaches()
        const result = mode === 'startup' ? await loadAllPluginsCacheOnly() : await loadAllPlugins()
        return result.enabled.find(plugin => plugin.source === canonicalId)
      }
      const stale = join(f.plugin, 'obsolete.txt')
      await writeFile(stale, 'old')
      await writeFile(archive, await createZipFromDirectory(f.plugin))
      const first = await load()
      expect(first).toBeDefined()
      expect(await readFile(join(first!.path, 'obsolete.txt'), 'utf8')).toBe('old')
      await unlink(stale)
      await writeFile(f.files.skill, 'updated')
      await writeFile(archive, await createZipFromDirectory(f.plugin))
      const next = await load()
      expect(next).toBeDefined()
      expect(await readFile(join(next!.path, 'skills/office-feishu/SKILL.md'), 'utf8')).toBe('updated')
      await expect(readFile(join(next!.path, 'obsolete.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(join(first!.path, 'skills/office-feishu/SKILL.md'), 'utf8')).toContain('Released Feishu connector')
    })
  })

  test('ZIP replacement keeps an unreadable archive on explicit refresh for recovery', async () => {
    await withExternalZip(async archive => {
      await writeFile(archive, 'truncated')
      f.resetCaches()
      const loaded = await loadAllPlugins()
      expect(loaded.enabled.some(plugin => plugin.source === canonicalId)).toBe(false)
      expect(loaded.errors.some(error => error.source === canonicalId)).toBe(true)
      expect(await readFile(archive, 'utf8')).toBe('truncated')
    })
  })

  test('startup sync keeps existing scope owners when a second plugin is missing', async () => {
    const installed = await f.readJson(f.files.installed)
    const settings = await f.readJson(f.files.settings)
    const project = join(dirname(f.config), '.claude', 'settings.json')
    await f.json(project, { enabledPlugins: { [canonicalId]: false } })
    await f.json(f.files.settings, { ...settings, enabledPlugins: { ...settings.enabledPlugins, [legacyId]: true } })
    f.resetCaches()

    await migrateFromEnabledPlugins()

    expect(await f.readJson(f.files.installed)).toEqual(installed)
    expect(await f.readJson(project)).toEqual({ enabledPlugins: { [canonicalId]: false } })
  })

  test.each(['flat', 'versioned', 'local'] as const)('startup sync records the actual %s installation and reloads its skills', async kind => {
    const market = await f.readJson(f.files.market)
    const entry = market.plugins[0]
    const flat = join(f.config, 'plugins', 'cache', entry.name)
    const actual = kind === 'local' ? f.plugin : kind === 'flat' ? flat : f.userEntry.installPath
    if (kind !== 'local') entry.source = { source: 'github', repo: 'fixture/office-feishu' }
    if (kind !== 'versioned') await rename(f.userEntry.installPath, kind === 'flat' ? flat : join(f.config, 'displaced'))
    await f.json(f.files.market, market)
    await f.json(f.files.installed, { version: 2, plugins: {} })
    f.resetCaches()

    await migrateFromEnabledPlugins()

    const saved = await f.readJson(f.files.installed)
    expect(saved.plugins[canonicalId]).toMatchObject([{ scope: 'user', installPath: actual, version: entry.version }])
    f.resetCaches()
    const plugin = (await loadAllPluginsCacheOnly()).enabled.find(row => row.source === canonicalId)
    expect(plugin?.path).toBe(actual)
    expect(await readFile(join(actual, 'skills/office-feishu/SKILL.md'), 'utf8')).toContain('Released Feishu connector')
  })

  test.each([true, false])('cache-only startup ignores a foreign project installation (user installed: %s)', async global => {
    const market = await f.readJson(f.files.market)
    market.plugins[0].source = { source: 'github', repo: 'fixture/office-feishu' }
    await f.json(f.files.market, market)
    const foreign = join(f.config, 'other-project-cache')
    await cp(f.plugin, foreign, { recursive: true })
    const entries = [{ ...f.projectEntry, installPath: foreign }, ...(global ? [f.userEntry] : [])]
    await f.json(f.files.installed, { version: 2, plugins: { [canonicalId]: entries } })
    f.resetCaches()

    await migrateFromEnabledPlugins()

    expect((await f.readJson(f.files.installed)).plugins[canonicalId]).toEqual(entries)
    const plugin = (await loadAllPluginsCacheOnly()).enabled.find(row => row.source === canonicalId)
    expect(plugin?.path).toBe(global ? f.userEntry.installPath : undefined)
  })

  test('a missing qualified installation never removes its installed namesake', async () => {
    const before = await f.snapshot()
    const result = await uninstallPluginOp(legacyId, 'user', false)
    expect(result.success).toBe(false)
    expect(await f.snapshot()).toEqual(before)
  })

  test('the shared uninstall helper honors a full legacy ID even when the canonical namesake is listed first', async () => {
    await coexist(false)
    const result = await uninstallPluginOp(legacyId, 'user', false)
    expect(result).toMatchObject({ success: true, pluginId: legacyId })
    const installed = await f.readJson(f.files.installed)
    expect(installed.plugins[canonicalId]).toEqual([f.userEntry, f.projectEntry])
    expect(installed.plugins[legacyId]).toBeUndefined()
    expect((await f.readJson(f.files.settings)).enabledPlugins[canonicalId]).toBe(true)
  })

  test('removes only the canonical user installation, not a same-name external legacy marketplace or another scope', async () => {
    const foreign = join(f.config, 'external-marketplace')
    const foreignPlugin = join(foreign, 'plugins', 'office-feishu')
    await cp(f.plugin, foreignPlugin, { recursive: true })
    const foreignManifest = join(foreign, '.claude-plugin', 'marketplace.json')
    await f.json(foreignManifest, { name: 'haha-connectors', owner: { name: 'External owner' }, plugins: [{ name: 'office-feishu', source: './plugins/office-feishu', version: '1.0.95-connector.1' }] })
    const external = { ...f.registration, source: { source: 'directory', path: foreign, futureSource: 'external' }, installLocation: foreign }
    await f.json(f.files.known, { 'echoflow-connectors': f.registration, 'haha-connectors': external })
    const installed = await f.readJson(f.files.installed)
    installed.plugins[legacyId] = [{ ...f.userEntry, installPath: foreignPlugin }]
    await f.json(f.files.installed, installed)
    const settings = await f.readJson(f.files.settings)
    // Put the foreign name first, opposite to the fully-qualified uninstall request.
    settings.enabledPlugins = { [legacyId]: true, [canonicalId]: false }
    await f.json(f.files.settings, settings)
    const project = f.projectEntry.projectPath
    await f.json(join(project, '.claude', 'settings.json'), { enabledPlugins: { [canonicalId]: true } })
    f.resetCaches()
    const marketBefore = await readFile(f.files.market)
    const skillBefore = await readFile(f.files.skill)
    const foreignBefore = await readFile(foreignManifest, 'utf8')
    const foreignPluginBefore = await readFile(join(foreignPlugin, '.claude-plugin', 'plugin.json'), 'utf8')
    const credentialsBefore = await readFile(f.files.credentials, 'utf8')
    await removeConnectorPlugin(releasedFeishu)
    const after = await f.readJson(f.files.installed)
    expect(after.plugins[canonicalId]).toEqual([f.projectEntry])
    expect(after.plugins[legacyId]).toEqual(installed.plugins[legacyId])
    expect(after.futureRegistry).toEqual({ keep: true })
    expect((await f.readJson(f.files.known))['haha-connectors']).toEqual(external)
    const remainingSettings = await f.readJson(f.files.settings)
    expect(remainingSettings.enabledPlugins[legacyId]).toBe(true)
    expect(remainingSettings.pluginConfigs[legacyId]).toEqual(settings.pluginConfigs[legacyId])
    expect(await readFile(foreignManifest, 'utf8')).toBe(foreignBefore)
    expect(await readFile(join(foreignPlugin, '.claude-plugin', 'plugin.json'), 'utf8')).toBe(foreignPluginBefore)
    expect(await readFile(f.files.credentials, 'utf8')).toBe(credentialsBefore)
    f.resetCaches()
    const reloaded = await loadInstalledPluginsForProject(project)
    const plugin = reloaded.enabled.find(item => item.source === canonicalId)
    expect(plugin?.path).toBe(f.plugin)
    expect(await readFile(join(plugin!.path, 'skills/office-feishu/SKILL.md'))).toEqual(skillBefore)
    expect(await readFile(f.files.market)).toEqual(marketBefore)
    expect((await f.readJson(f.files.market)).futureMarketplace).toEqual({ keep: true })
  })

  test('rejects a conflicting on-disk marketplace before changing any existing plugin, settings or registration', async () => {
    await f.json(f.files.known, { 'echoflow-connectors': f.registration, 'haha-connectors': f.registration })
    const market = await f.readJson(f.files.market)
    await f.json(f.files.market, { ...market, name: 'unrelated-marketplace' })
    f.resetCaches()
    const before = await f.snapshot()
    await expect(installConnectorPlugin(getConnectorDefinition('feishu')!, f.installation)).rejects.toThrow()
    expect(await f.snapshot()).toEqual(before)
  })
})
