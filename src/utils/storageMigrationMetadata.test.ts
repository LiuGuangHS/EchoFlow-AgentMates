import { afterEach, describe, expect, test } from 'bun:test'
import { cp, link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { relocateManagedData } from './storageMigrationMetadata.js'
import { buildEchoFlowOwnershipMarker, resolveStorageBinding } from './echoFlowConfigRoot.js'
import { PRODUCT_IDENTITY } from './productIdentity.generated.js'
import { loadInstalledPluginsFromDisk } from './plugins/installedPluginsManager.js'
import { loadKnownMarketplacesConfig } from './plugins/marketplaceManager.js'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function fixture() {
  // macOS tmpdir may use /var while realpath uses /private/var. The
  // explicit alias fixture below supplies the alternate root intentionally.
  const root = await realpath(await mkdtemp(join(tmpdir(), 'storage-metadata-')))
  roots.push(root)
  const source = join(root, 'source')
  const target = join(root, 'target')
  const stage = join(root, 'stage')
  await mkdir(source)
  const put = async (relativePath: string, value: unknown) => {
    const file = join(source, relativePath)
    await mkdir(join(file, '..'), { recursive: true })
    await writeFile(file, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value))
  }
  return { root, source, target, stage, put }
}

describe('copied storage metadata migration', () => {
  const wholeRoot = {
    internalDirectory: 'echoflow-code', sourceInternalDirectory: 'cc-haha', writeRelocations: false,
  } as const

  test.each([
    ['connectors/state.json', '{"schemaVersion":1,"connectors":{},"extra":"\xff"}'],
    ['plugins/known_marketplaces.json', '{"local":{"installLocation":"external","source":{"source":"url"},"extra":"\xff"}}'],
    ['cowork_plugins/installed_plugins_v2.json', '{"version":2,"plugins":{},"extra":"\xff"}'],
  ])('whole-root migration rejects malformed UTF-8 in %s before rewriting it', async (file, text) => {
    const { source, target, stage, put } = await fixture()
    const bytes = Buffer.from(text, 'latin1')
    await put(file, bytes)
    await cp(source, stage, { recursive: true })
    await expect(relocateManagedData(source, target, stage, wholeRoot)).rejects.toThrow()
    expect(await readFile(join(stage, file))).toEqual(bytes)
    expect(await readFile(join(source, file))).toEqual(bytes)
  })

  test('whole-root migration preserves BOM and genuine replacement characters in legacy connector and plugin paths', async () => {
    const { source, target, stage, put } = await fixture()
    const files = (root: string) => {
      const directory = join(root, 'connectors/runtime/工具\uFFFD')
      const installation = { directory, command: join(directory, 'bin'), args: ['--dir', directory], env: { DWS_CONFIG_DIR: directory, extra: source } }
      const market = { installLocation: directory, lastUpdated: '2026-01-01', source: { source: 'directory', path: directory, extra: source } }
      return {
        'connectors/state.json': { schemaVersion: 0, connectors: { dingtalk: { installation } } },
        'plugins/known_marketplaces.json': { version: market },
        'plugins/installed_plugins.json': { version: 1, plugins: { 'tool@version': { installPath: directory, installedAt: '2026-01-01', version: '1', extra: source } } },
      }
    }
    const encode = (value: unknown) => '\uFEFF' + JSON.stringify(value) + '\r\n'
    for (const [file, value] of Object.entries(files(source))) await put(file, encode(value))
    const receipt = '{"version":2,"previousRoots":[],"mappings":[],"extra":true}\n'
    await put('echoflow-code/storage-relocations.json', receipt)
    await cp(source, stage, { recursive: true })
    await relocateManagedData(source, target, stage, wholeRoot)
    for (const [file, value] of Object.entries(files(target))) {
      expect(await readFile(join(stage, file))).toEqual(Buffer.from(encode(value)))
    }
    expect(await readFile(join(stage, 'echoflow-code/storage-relocations.json'), 'utf8')).toBe(receipt)
    await rename(stage, target)
    const previous = process.env.CLAUDE_CONFIG_DIR
    const previousCache = process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR
    try {
      process.env.CLAUDE_CONFIG_DIR = target
      delete process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR
      const expected = files(target)
      expect(loadInstalledPluginsFromDisk().plugins['tool@version']?.[0]).toMatchObject(
        expected['plugins/installed_plugins.json'].plugins['tool@version'],
      )
      expect((await loadKnownMarketplacesConfig()).version?.installLocation).toBe(
        expected['plugins/known_marketplaces.json'].version.installLocation,
      )
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = previous
      if (previousCache === undefined) delete process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR
      else process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR = previousCache
    }
  })

  test.each(['utf8', 'utf16le'] as const)('whole-root migration preserves %s numeric fields while rebasing only installed plugin paths', async encoding => {
    const { source, target, stage, put } = await fixture()
    const file = 'cowork_plugins/installed_plugins_v2.json'
    const contents = (root: string) => `{"version":2,"plugins":{"p@m":[{"installPath":${JSON.stringify(join(root, 'plugins/cache'))},"extra":{"id":9007199254740993,"path":${JSON.stringify(source)}}}]}}\n`
    const bytes = (root: string) => Buffer.from((encoding === 'utf16le' ? '\uFEFF' : '') + contents(root), encoding)
    await put(file, bytes(source))
    await cp(source, stage, { recursive: true })
    await relocateManagedData(source, target, stage, wholeRoot)
    expect(await readFile(join(stage, file))).toEqual(bytes(target))
    expect(await readFile(join(source, file))).toEqual(bytes(source))
  })

  test.each([
    ['connectors/state.json', '{"schemaVersion":2,"connectors":{}}'],
    ['plugins/installed_plugins.json', '{"version":3,"plugins":{}}'],
    ['connectors/state.json', '{"schemaVersion":2,"schemaVersion":1,"connectors":{}}'],
    ['plugins/installed_plugins.json', '{"version":3,"version":2,"plugins":{}}'],
  ])('whole-root migration leaves future or ambiguous versions untouched in %s', async (file, text) => {
    const { source, target, stage, put } = await fixture()
    await put(file, text)
    await cp(source, stage, { recursive: true })
    await expect(relocateManagedData(source, target, stage, wholeRoot)).rejects.toThrow()
    expect(await readFile(join(stage, file), 'utf8')).toBe(text)
  })

  test('relocation records retain precise extensions when another root is added', async () => {
    const { source, target, stage, put } = await fixture()
    const file = 'cc-haha/storage-relocations.json'
    const raw = '\uFEFF{"version":1,"previousRoots":[],"externalId":9007199254740993}'
    await put(file, raw)
    await cp(source, stage, { recursive: true })
    await relocateManagedData(source, target, stage)
    const saved = await readFile(join(stage, file), 'utf8')
    expect(saved).toContain('9007199254740993')
    expect(JSON.parse(saved).previousRoots).toEqual([source])
    expect(await readFile(join(source, file), 'utf8')).toBe(raw)
  })

  test('relocation records reject a shadowed version before any path rewrite', async () => {
    const { source, target, stage, put } = await fixture()
    const file = 'cc-haha/storage-relocations.json'
    const raw = '{"version":3,"version":1,"previousRoots":[]}'
    await put(file, raw)
    await cp(source, stage, { recursive: true })
    await expect(relocateManagedData(source, target, stage)).rejects.toThrow()
    expect(await readFile(join(stage, file), 'utf8')).toBe(raw)
  })

  test('preserves both runtime and canonical roots and relocates canonical connector paths from an alias', async () => {
    const { root, source, target, stage, put } = await fixture()
    const alias = join(root, 'runtime-alias')
    await symlink(source, alias, 'junction')
    const directory = join(source, 'connectors', 'runtime', 'dingtalk', '1.0.50-win32-x64')
    await put('connectors/state.json', { connectors: { dingtalk: { enabled: true, installation: {
      directory, command: join(directory, 'dws.exe'), args: [], env: {},
    } } } })
    await cp(source, stage, { recursive: true })
    await relocateManagedData(alias, target, stage)
    const state = JSON.parse(await readFile(join(stage, 'connectors/state.json'), 'utf8'))
    expect(state.connectors.dingtalk).toMatchObject({ enabled: true, installation: { directory: join(target, 'connectors/runtime/dingtalk/1.0.50-win32-x64') } })
    expect(JSON.parse(await readFile(join(stage, 'cc-haha/storage-relocations.json'), 'utf8')).previousRoots).toEqual([alias, source])
  })

  test('rebases old connector/plugin fixtures, regenerates owned skills and preserves shared state and transcript bytes', async () => {
    const { root, source, target, stage, put } = await fixture()
    const older = join(root, 'older')
    const nativeDir = join(source, 'connectors', 'runtime', 'dingtalk', '1.0.50-win32-x64')
    const cache = join(source, 'plugins', 'cache', 'haha-connectors', 'office-dingtalk', '1.0.50-connector.1')
    await put('cc-haha/storage-relocations.json', { version: 1, previousRoots: [older, source], futureField: { keep: true } })
    await put('connectors/state.json', { unknown: 123, connectors: { dingtalk: { installed: true, enabled: true, installedVersion: '1.0.50', unknownRecord: 'keep', installation: {
      directory: nativeDir, command: join(nativeDir, 'dws.exe'), args: [], env: { DWS_CONFIG_DIR: join(source, 'connectors', 'accounts', 'dingtalk', 'dws'), DWS_KEYCHAIN_DIR: join(source, 'connectors', 'accounts', 'dingtalk', 'keychain'), DWS_DISABLE_KEYCHAIN: '1', UNKNOWN: 'keep' }, unknownInstall: true,
    } } } })
    await put('plugins/known_marketplaces.json', {
      'haha-connectors': { source: { source: 'directory', path: join(source, 'connectors', 'marketplace'), unknown: true }, installLocation: join(source, 'connectors', 'marketplace'), extra: true },
      external: { source: { source: 'file', path: join(root, 'external.json') }, installLocation: join(root, 'external.json') },
    })
    await put('plugins/installed_plugins.json', { version: 2, extra: true, plugins: { 'office-dingtalk@haha-connectors': [{ installPath: cache, projectPath: '/external/project', scope: 'user', version: '1.0.50-connector.1', unknown: 'keep' }] } })
    await put('plugins/cache/haha-connectors/office-dingtalk/1.0.50-connector.1/skills/office-dingtalk/SKILL.md', 'old generated skill')
    await put('connectors/marketplace/plugins/office-dingtalk/skills/office-dingtalk/SKILL.md', 'old generated skill')
    const settings = JSON.stringify({ enabledPlugins: { 'office-dingtalk@haha-connectors': true }, unknown: true })
    const transcript = JSON.stringify({ type: 'user', message: { content: `@"${join(source, 'uploads', 'session', 'image.png')}" historical text` } }) + '\n'
    await put('settings.json', settings)
    await put('projects/repo/session.jsonl', transcript)
    await cp(source, stage, { recursive: true })
    await relocateManagedData(source, target, stage)
    const state = JSON.parse(await readFile(join(stage, 'connectors', 'state.json'), 'utf8'))
    expect(state).toMatchObject({ unknown: 123, connectors: { dingtalk: { enabled: true, unknownRecord: 'keep', installation: { directory: nativeDir.replace(source, target), unknownInstall: true, env: { UNKNOWN: 'keep', DWS_CONFIG_DIR: join(target, 'connectors', 'accounts', 'dingtalk', 'dws') } } } } })
    const marketplaces = JSON.parse(await readFile(join(stage, 'plugins', 'known_marketplaces.json'), 'utf8'))
    expect(marketplaces['haha-connectors']).toMatchObject({ extra: true, source: { path: join(target, 'connectors', 'marketplace'), unknown: true } })
    expect(marketplaces.external.installLocation).toBe(join(root, 'external.json'))
    const plugins = JSON.parse(await readFile(join(stage, 'plugins', 'installed_plugins.json'), 'utf8'))
    expect(plugins.plugins['office-dingtalk@haha-connectors'][0]).toMatchObject({ installPath: cache.replace(source, target), projectPath: '/external/project', unknown: 'keep' })
    for (const file of ['plugins/cache/haha-connectors/office-dingtalk/1.0.50-connector.1/skills/office-dingtalk/SKILL.md', 'connectors/marketplace/plugins/office-dingtalk/skills/office-dingtalk/SKILL.md']) {
      const skill = await readFile(join(stage, file), 'utf8')
      expect(skill).toContain(nativeDir.replace(source, target))
      expect(skill).toContain('@1.0.50')
      expect(skill).not.toContain(source)
    }
    expect(await readFile(join(stage, 'settings.json'), 'utf8')).toBe(settings)
    expect(await readFile(join(stage, 'projects/repo/session.jsonl'), 'utf8')).toBe(transcript)
    expect(await readFile(join(source, 'connectors/marketplace/plugins/office-dingtalk/skills/office-dingtalk/SKILL.md'), 'utf8')).toBe('old generated skill')
    expect(JSON.parse(await readFile(join(stage, 'cc-haha/storage-relocations.json'), 'utf8')))
      .toEqual({ version: 1, previousRoots: [older, source], futureField: { keep: true } })
  })

  for (const scenario of ['missing marketplace', 'foreign marketplace', 'foreign cache'] as const) {
    test(`does not regenerate legacy connector skills with ${scenario}`, async () => {
      const { source, target, stage, put } = await fixture()
      const directory = join(source, 'connectors/runtime/dingtalk/1.0.50-win32-x64')
      const marketplace = join(source, scenario === 'foreign marketplace' ? 'unrelated-marketplace' : 'connectors/marketplace')
      const cache = scenario === 'foreign cache' ? 'unrelated-cache' : 'plugins/cache/haha-connectors/office-dingtalk/1.0.50-connector.1'
      await put('connectors/state.json', { connectors: { dingtalk: { installation: {
        directory, command: join(directory, 'dws.exe'), args: [], env: {},
      } } } })
      if (scenario !== 'missing marketplace') {
        await put('plugins/known_marketplaces.json', {
          'haha-connectors': { source: { source: 'directory', path: marketplace }, installLocation: marketplace },
        })
      }
      await put('plugins/installed_plugins.json', { version: 2, plugins: {
        'office-dingtalk@haha-connectors': [{ installPath: join(source, cache), scope: 'user' }],
      } })
      const skill = join(cache, 'skills/office-dingtalk/SKILL.md')
      await put(skill, 'unverified skill bytes')
      await cp(source, stage, { recursive: true })
      await relocateManagedData(source, target, stage)
      expect(await readFile(join(stage, skill), 'utf8')).toBe('unverified skill bytes')
      expect(await readFile(join(source, skill), 'utf8')).toBe('unverified skill bytes')
    })
  }

  test('supports old plugin V1/cowork fixtures even when the old source no longer exists', async () => {
    const { source, target, stage, put } = await fixture()
    await put('cowork_plugins/installed_plugins.json', { version: 1, plugins: { 'plugin@market': { installPath: join(source, 'cowork_plugins/cache/plugin'), version: '1' } } })
    await cp(source, stage, { recursive: true })
    await rm(source, { recursive: true })
    await relocateManagedData(source, target, stage)
    expect(JSON.parse(await readFile(join(stage, 'cowork_plugins/installed_plugins.json'), 'utf8')).plugins['plugin@market'].installPath)
      .toBe(join(target, 'cowork_plugins/cache/plugin'))
  })

  test('only the configured, marked plugin registry in the staged profile is relocated', async () => {
    const { source, target, stage, put } = await fixture()
    const folder = 'tools/custom plugins'
    const filename = 'installed_plugins_v2.json'
    const bytes = (base: string) => Buffer.from('\uFEFF' + JSON.stringify({
      version: 2, plugins: { 'tool@market': [{
        installPath: join(base, folder, 'cache/tool'), scope: 'user', futurePath: source,
      }] },
    }) + '\r\n', 'utf16le')
    const marker = buildEchoFlowOwnershipMarker()
    const original = bytes(source)
    await put(join(folder, filename), original)
    await put(join(folder, 'cache/tool/plugin.json'), { name: 'tool' })
    await put(join('other', filename), original)
    const unrelated = { env: { CLAUDE_CODE_PLUGIN_CACHE_DIR: join(source, 'other') } }
    await put('projects/fixture/.claude/settings.json', unrelated)
    await put('settings.json', { schemaVersion: 999, ...unrelated })
    await put('cowork_settings.json', JSON.stringify(unrelated) + 'truncated')
    const history = join('echoflow-code/migration-history/previous', filename)
    await put(history, original)
    await cp(source, stage, { recursive: true })
    const previous = process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR
    try {
      const staged = join(stage, folder, filename)
      process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR = join(source, folder)
      await relocateManagedData(source, target, stage, wholeRoot)
      expect(await readFile(staged)).toEqual(original)
      await put('app.json', marker)
      await cp(join(source, 'app.json'), join(stage, 'app.json'))
      for (const outside of [source + '-elsewhere', target, join(source, 'echoflow-code/migration-history/previous')]) {
        process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR = outside
        await relocateManagedData(source, target, stage, wholeRoot)
        expect(await readFile(staged)).toEqual(original)
        expect(await readFile(join(stage, history))).toEqual(original)
      }
      process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR = join(source, folder)
      await relocateManagedData(source, target, stage, wholeRoot)
      expect(await readFile(staged)).toEqual(bytes(target))
      expect(await readFile(join(stage, 'other', filename))).toEqual(original)
      expect(await readFile(join(stage, 'settings.json'))).toEqual(await readFile(join(source, 'settings.json')))
      expect(await readFile(join(source, folder, filename))).toEqual(original)
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR
      else process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR = previous
    }
  })

  test('an in-place plugin override needs the selected root marker and the matching staged namespace', async () => {
    const { source, target, stage } = await fixture()
    const legacy = join(target, 'cc-haha')
    const settings = join(target, 'cowork_settings.json')
    const file = join(stage, 'echoflow-code/tools/installed_plugins.json')
    const registry = (root: string) => JSON.stringify({
      version: 1, plugins: { 'tool@market': { installPath: join(root, 'tools/cache/tool') } },
    })
    await mkdir(legacy, { recursive: true })
    await mkdir(join(stage, 'echoflow-code/tools'), { recursive: true })
    await writeFile(file, registry(legacy))
    await writeFile(settings, JSON.stringify({ env: { CLAUDE_CODE_PLUGIN_CACHE_DIR: join(legacy, 'tools') } }))
    const internal = { internalDirectory: 'echoflow-code', internalOnly: true, writeRelocations: false } as const
    await relocateManagedData(legacy, target, stage, internal)
    expect(await readFile(file, 'utf8')).toBe(registry(legacy))
    await writeFile(join(target, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
    await relocateManagedData(source, target, stage, internal)
    expect(await readFile(file, 'utf8')).toBe(registry(legacy))
    await relocateManagedData(legacy, target, stage, internal)
    expect(await readFile(file, 'utf8')).toBe(registry(join(target, 'echoflow-code')))
  })

  test('only a selected v0.7.7 custom desktop can rebase its in-place plugin override', async () => {
    const { source, target, stage, put } = await fixture()
    const legacy = join(source, 'cc-haha')
    const selected = resolveStorageBinding({ env: {}, roots: [source] })
    const internal = { internalDirectory: 'echoflow-code', internalOnly: true, writeRelocations: false } as const
    const registry = (root: string) => JSON.stringify({
      version: 1, plugins: { 'tool@market': { installPath: join(root, 'tools/cache/tool') } },
    })
    const marker = JSON.stringify({ owner: PRODUCT_IDENTITY.storageName, appId: 'com.echoflow.code.desktop', schemaVersion: 1 })
    await put('app.json', marker)
    await put('settings.json', { env: { CLAUDE_CODE_PLUGIN_CACHE_DIR: join(legacy, 'tools') } })
    await put('cc-haha/tools/installed_plugins.json', registry(legacy))
    await cp(legacy, join(stage, 'echoflow-code'), { recursive: true })
    const staged = join(stage, 'echoflow-code/tools/installed_plugins.json')
    await relocateManagedData(legacy, source, stage, { ...internal, selected })
    expect(await readFile(staged, 'utf8')).toBe(registry(legacy))

    await put('desktop-server-state.json', { lastPort: 46827 })
    await put('cc-haha/diagnostics/electron-host.log', 'host')
    await put('cc-haha/db/index-v1.sqlite', 'index')
    await put('cc-haha/db/search-index-v1.sqlite', 'search')
    for (const binding of [undefined, { ...selected, selection: 'default' as const }, resolveStorageBinding({ env: {}, roots: [target] })]) {
      await relocateManagedData(legacy, source, stage, { ...internal, selected: binding })
      expect(await readFile(staged, 'utf8')).toBe(registry(legacy))
    }
    await cp(join(source, 'app.json'), join(stage, 'app.json'))
    await cp(join(source, 'settings.json'), join(stage, 'settings.json'))
    await relocateManagedData(source, target, stage, { ...wholeRoot, selected })
    expect(await readFile(staged, 'utf8')).toBe(registry(legacy))
    await relocateManagedData(legacy, source, stage, { ...internal, selected })
    expect(await readFile(staged, 'utf8')).toBe(registry(selected.internalDir))
    expect(await readFile(join(legacy, 'tools/installed_plugins.json'), 'utf8')).toBe(registry(legacy))
    expect(await readFile(join(source, 'app.json'), 'utf8')).toBe(marker)
  })

  test('rejects unsupported schemas and overlapping previous roots', async () => {
    const { source, target, stage, put } = await fixture()
    await put('cc-haha/storage-relocations.json', { version: 2, previousRoots: [] })
    await cp(source, stage, { recursive: true })
    await expect(relocateManagedData(source, target, stage)).rejects.toThrow('Unsupported')
    await writeFile(join(stage, 'cc-haha/storage-relocations.json'), JSON.stringify({ version: 1, previousRoots: [join(target, 'nested')] }))
    await expect(relocateManagedData(source, target, stage)).rejects.toThrow('overlaps')
  })

  test('rejects linked metadata instead of modifying a protected outside file', async () => {
    const { root, source, target, stage } = await fixture()
    await mkdir(join(stage, 'connectors'), { recursive: true })
    const outside = join(root, 'outside.json')
    const content = '{"connectors":{}}'
    await writeFile(outside, content)
    await link(outside, join(stage, 'connectors/state.json'))
    await expect(relocateManagedData(source, target, stage)).rejects.toThrow('independent')
    expect(await readFile(outside, 'utf8')).toBe(content)
  })
})
