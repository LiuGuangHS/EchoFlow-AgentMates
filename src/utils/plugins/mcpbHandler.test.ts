import '../../../preload.ts'
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import * as cli from '../../cli/exit.js'
import { pluginListHandler } from '../../cli/handlers/plugins.js'
import { buildFinalValues } from '../../commands/plugin/PluginOptionsDialog.js'
import type { PluginError } from '../../types/plugin.js'
import * as secureStorage from '../secureStorage/index.js'
import { plainTextStorage } from '../secureStorage/plainTextStorage.js'
import { resetSettingsCache, setCachedSettingsForSource } from '../settings/settingsCache.js'
import * as installed from './installedPluginsManager.js'
import {
  checkMcpbChanged,
  firstMcpbSource,
  loadMcpbFile,
  loadMcpServerUserConfig,
  saveMcpServerUserConfig,
  type UserConfigSchema,
} from './mcpbHandler.js'
import {
  extractMcpServersFromPlugins,
  getPluginMcpServers,
  loadPluginMcpServers,
} from './mcpPluginIntegration.js'
import * as loader from './pluginLoader.js'
import { clearPluginOptionsCache, savePluginOptions } from './pluginOptionsStorage.js'
import * as startup from './pluginStartupCheck.js'

const pluginId = 'demo@fixture'
const protectedConfig = {
  token: { type: 'string', title: 'Token', description: 'Token', sensitive: true, required: true },
} satisfies UserConfigSchema
const serverCode = 'console.log("local fixture")\n'
const manifest = {
  manifest_version: '0.3',
  name: 'example-server',
  version: '1.0.0',
  description: 'Local MCP bundle fixture',
  author: { name: 'Fixture' },
  server: {
    type: 'node',
    entry_point: 'server/index.js',
    mcp_config: { command: 'node', args: ['${__dirname}/server/index.js'] },
  },
}

let home: string
let pluginPath: string
const previousEnv = new Map<string, string | undefined>()
let restoreStorage: (() => void) | undefined

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'plugin-mcpb-'))
  pluginPath = join(home, 'local plugin')
  mkdirSync(join(pluginPath, '.claude-plugin'), { recursive: true })
  const config = join(home, 'config')
  mkdirSync(config)
  for (const [key, value] of Object.entries({
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: config,
    CLAUDE_CODE_PLUGIN_CACHE_DIR: join(config, 'plugins'),
  })) {
    previousEnv.set(key, process.env[key])
    process.env[key] = value
  }
  if (process.platform === 'darwin') {
    const storage = spyOn(secureStorage, 'getSecureStorage').mockReturnValue(plainTextStorage)
    restoreStorage = () => storage.mockRestore()
  }
  resetSettingsCache()
})

afterEach(() => {
  restoreStorage?.()
  restoreStorage = undefined
  loader.clearPluginCache()
  clearPluginOptionsCache()
  installed.clearInstalledPluginsCache()
  resetSettingsCache()
  for (const [key, value] of previousEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  previousEnv.clear()
  rmSync(home, { recursive: true, force: true })
})

function writeBundle(source: string, manifestText: string) {
  writeFileSync(join(pluginPath, source), zipSync({
    'manifest.json': strToU8(manifestText),
    'server/index.js': strToU8(serverCode),
  }))
}

async function loadPlugin(mcpServers: string | string[], userConfig?: UserConfigSchema) {
  writeFileSync(join(pluginPath, '.claude-plugin', 'plugin.json'), JSON.stringify({
    name: 'demo', mcpServers, userConfig,
  }))
  const { plugin, errors } = await loader.createPluginFromPath(pluginPath, pluginId, true, 'demo')
  expect(errors).toEqual([])
  return plugin
}

function registerLocalMarketplace(bundle = './legacy.mcpb', name = 'fixture') {
  const config = join(home, 'config')
  mkdirSync(join(config, 'plugins'), { recursive: true })
  writeFileSync(join(config, 'settings.json'), JSON.stringify({ enabledPlugins: { [pluginId]: true } }))
  writeFileSync(join(config, 'plugins', 'known_marketplaces.json'), JSON.stringify({
    fixture: {
      source: { source: 'directory', path: home }, installLocation: home,
      lastUpdated: '2026-01-01T00:00:00.000Z',
    },
  }))
  mkdirSync(join(home, '.claude-plugin'))
  writeFileSync(join(home, '.claude-plugin', 'marketplace.json'), JSON.stringify({
    name, owner: { name: 'Fixture' },
    plugins: [
      { name: 'other', source: './other', mcpServers: './other.mcpb' },
      { name: 'demo', source: './local plugin', version: '1.0.0', mcpServers: ['./unused.json', bundle] },
    ],
  }))
  resetSettingsCache()
}

async function loadMarketplacePlugin() {
  const result = await loader.loadInstalledPluginsForProject(home)
  expect(result.errors).toEqual([])
  const plugin = result.enabled.find(item => item.source === pluginId)
  if (!plugin) throw new Error('Missing local marketplace plugin')
  return plugin
}

test('a registered marketplace bundle can be configured and activated after a fresh plugin load', async () => {
  registerLocalMarketplace()
  await loadPlugin('./ordinary.json')
  writeFileSync(join(pluginPath, 'ordinary.json'), JSON.stringify({ other: { command: 'ordinary' } }))
  writeBundle('./legacy.mcpb', JSON.stringify({
    ...manifest, user_config: protectedConfig,
    server: { ...manifest.server, mcp_config: { command: 'node', env: { TOKEN: '${user_config.token}' } } },
  }))
  const plugin = await loadMarketplacePlugin()
  const source = firstMcpbSource(plugin.manifest.mcpServers)
  expect(source).toBe('./legacy.mcpb')
  if (!source) throw new Error('Missing Configure source')
  const prompt = await loadMcpbFile(source, plugin.path, plugin.source, undefined, undefined, true)
  expect(prompt).toMatchObject({ status: 'needs-config', configSchema: protectedConfig })
  const errors: PluginError[] = []
  expect(Object.keys(await getPluginMcpServers(plugin, errors) ?? {})).toEqual(['plugin:demo:other'])
  const saved = await loadMcpbFile(source, plugin.path, plugin.source, undefined, { token: 'fixture-test' })
  expect(saved).toHaveProperty('mcpConfig')
  const expected = {
    'plugin:demo:other': { command: 'ordinary' },
    'plugin:demo:example-server': { command: 'node', env: { TOKEN: 'fixture-test' } },
  }
  const fresh = await loadMarketplacePlugin()
  expect(await getPluginMcpServers(fresh, errors)).toMatchObject(expected)
  expect(firstMcpbSource(fresh.manifest.mcpServers)).toBe(source)
  const reloaded = await loader.loadAllPlugins()
  expect(reloaded.errors).toEqual([])
  const cached = reloaded.enabled.find(item => item.source === pluginId)
  if (!cached) throw new Error('Missing reloaded plugin')
  expect(cached.path).not.toBe(plugin.path)
  expect(firstMcpbSource(cached.manifest.mcpServers)).toBe(source)
  expect(await getPluginMcpServers(cached, errors)).toMatchObject(expected)
  expect(errors).toEqual([])
})

test('explicit plugin sources win over legacy bundles and only the authorized marketplace supplies them', async () => {
  registerLocalMarketplace()
  writeBundle('./legacy.mcpb', JSON.stringify(manifest))
  writeBundle('./own.mcpb', JSON.stringify({ ...manifest, name: 'explicit' }))
  await loadPlugin('./own.mcpb')
  const own = await loadMarketplacePlugin()
  expect(Object.keys(await getPluginMcpServers(own) ?? {})).toEqual(['plugin:demo:explicit'])

  await loadPlugin('./ordinary.json')
  const inline = await loader.createPluginFromPath(pluginPath, 'demo@inline', true, 'demo')
  expect(await getPluginMcpServers(inline.plugin)).toBeUndefined()
  writeFileSync(join(pluginPath, 'ordinary.json'), JSON.stringify({ [manifest.name]: { command: 'explicit' } }))
  const overridden = await loadMarketplacePlugin()
  expect(await getPluginMcpServers(overridden)).toMatchObject({
    'plugin:demo:example-server': { command: 'explicit' },
  })

  setCachedSettingsForSource('policySettings', { strictKnownMarketplaces: [] })
  const blocked = await loader.loadInstalledPluginsForProject(home)
  expect(blocked.enabled).toEqual([])
  expect(blocked.errors).toMatchObject([{ type: 'marketplace-blocked-by-policy', source: pluginId }])
})

for (const mismatch of ['registration', 'catalog']) {
  test(`a mismatched ${mismatch} cannot supplement an installed plugin with a legacy bundle`, async () => {
    registerLocalMarketplace('./legacy.mcpb', mismatch === 'catalog' ? 'other' : 'fixture')
    if (mismatch === 'registration') {
      writeFileSync(join(home, 'config', 'plugins', 'known_marketplaces.json'), JSON.stringify({
        fixture: { installLocation: home },
      }))
    }
    await loadPlugin('./ordinary.json')
    writeFileSync(join(pluginPath, 'ordinary.json'), JSON.stringify({ other: { command: 'ordinary' } }))
    writeBundle('./legacy.mcpb', JSON.stringify(manifest))
    const plugin = await loadMarketplacePlugin()
    expect(Object.keys(await getPluginMcpServers(plugin) ?? {})).toEqual(['plugin:demo:other'])
  })
}

for (const bundle of ['./../outside.mcpb', './link.mcpb']) {
  test(`legacy source ${bundle} must resolve inside the installation`, async () => {
    registerLocalMarketplace(bundle)
    await loadPlugin('./ordinary.json')
    writeFileSync(join(pluginPath, 'ordinary.json'), JSON.stringify({ other: { command: 'ordinary' } }))
    writeBundle('../outside.mcpb', JSON.stringify(manifest))
    if (bundle === './link.mcpb') symlinkSync('../outside.mcpb', join(pluginPath, bundle))
    const plugin = await loadMarketplacePlugin()
    const errors: PluginError[] = []
    expect(Object.keys(await getPluginMcpServers(plugin, errors) ?? {})).toEqual(['plugin:demo:other'])
    expect(errors).toMatchObject([{ type: 'mcpb-extract-failed', mcpbPath: bundle }])
  })
}

test('plugin list --json attributes lazy manifest errors to the failing installation', async () => {
  writeBundle('./broken.mcpb', '{"name":')
  writeBundle('./inline.mcpb', JSON.stringify({ ...manifest, version: 123 }))
  const plugin = await loadPlugin('./broken.mcpb')
  const inline = {
    ...plugin, source: 'demo@inline', repository: 'demo@inline',
    manifest: { ...plugin.manifest, mcpServers: './inline.mcpb' },
  }
  using installations = spyOn(installed, 'loadInstalledPluginsV2').mockReturnValue({
    version: 2, plugins: { [pluginId]: [{ scope: 'user', installPath: pluginPath }] },
  })
  using scopes = spyOn(startup, 'getPluginEditableScopes').mockReturnValue(new Map())
  using load = spyOn(loader, 'loadAllPlugins').mockResolvedValue({
    enabled: [plugin, inline], disabled: [], errors: [],
  })
  const done = new Error('listing complete')
  using output = spyOn(cli, 'cliOk').mockImplementation(() => { throw done })
  await expect(pluginListHandler({ json: true })).rejects.toBe(done)
  const listed = JSON.parse(output.mock.calls[0]?.[0] ?? 'null')
  expect(listed).toMatchObject([
    { id: pluginId, errors: [expect.stringContaining('./broken.mcpb')] },
    { id: 'demo@inline', errors: [expect.stringContaining('./inline.mcpb')] },
  ])
})

for (const source of ['./example.mcpb', './example.dxt']) {
  test(`activates ${source} with its extracted entry point and plugin scope`, async () => {
    const { manifest_version, ...legacy } = manifest
    writeBundle(source, JSON.stringify(source.endsWith('.dxt') ? { ...legacy, dxt_version: '0.2' } : manifest))
    const plugin = await loadPlugin(source)
    const errors: PluginError[] = []
    const servers = await getPluginMcpServers(plugin, errors)
    expect(errors).toEqual([])
    const server = servers?.['plugin:demo:example-server']
    if (!server || !('command' in server)) throw new Error('Expected a stdio server')
    expect(server.command).toBe('node')
    expect(server.scope).toBe('dynamic')
    expect(server.pluginSource).toBe(pluginId)
    expect(server.env?.CLAUDE_PLUGIN_ROOT).toBe(pluginPath)
    expect(server.args).toHaveLength(1)
    const [entry] = server.args
    expect(isAbsolute(entry)).toBe(true)
    expect(readFileSync(entry, 'utf8')).toBe(serverCode)
  })
}

test('a cold Configure request prompts even if all options are optional', async () => {
  const source = './configure.mcpb'
  writeBundle(source, JSON.stringify({
    ...manifest,
    user_config: { label: { type: 'string', title: 'Label', description: 'Label' } },
  }))
  const pending = await loadMcpbFile(source, pluginPath, pluginId, undefined, undefined, true)
  if (!('status' in pending)) throw new Error('Missing configuration prompt')
  expect(pending.validationErrors).toEqual([])
  expect(await checkMcpbChanged(source, pluginPath)).toBe(false)
})

test('unfilled optional bundle fields activate alongside defaults and saved values', async () => {
  const source = './optional.mcpb'
  const user_config = {
    label: { type: 'string', title: 'Label', description: 'Label' },
    token: { type: 'string', title: 'Token', description: 'Token', sensitive: true },
    count: { type: 'number', title: 'Count', description: 'Count', default: 0 },
    enabled: { type: 'boolean', title: 'Enabled', description: 'Enabled', default: false },
    paths: { type: 'string', title: 'Paths', description: 'Paths', multiple: true },
  } satisfies UserConfigSchema
  const mcp_config = {
    command: 'node',
    args: ['--label=${user_config.label}', '${user_config.token}', '${user_config.paths}'],
    env: {
      LABEL: '${user_config.label}', TOKEN: '${user_config.token}',
      COUNT: '${user_config.count}', ENABLED: '${user_config.enabled}',
    },
  }
  writeBundle(source, JSON.stringify({ ...manifest, user_config, server: { ...manifest.server, mcp_config } }))
  const plugin = await loadPlugin(source)
  const errors: PluginError[] = []
  const active = await getPluginMcpServers(plugin, errors)
  expect(errors).toEqual([])
  expect(active?.['plugin:demo:example-server']).toMatchObject({
    args: ['--label=', ''],
    env: { LABEL: '', TOKEN: '', COUNT: '0', ENABLED: 'false' },
  })
  expect(loadMcpServerUserConfig(pluginId, manifest.name)).toBeNull()
  const options = { label: user_config.label }
  savePluginOptions(pluginId, { label: 'inherited' }, options)
  const withOptions = await loadPlugin(source, options)
  const blank = buildFinalValues(['paths'], {}, user_config, undefined)
  expect(await loadMcpbFile(source, pluginPath, pluginId, undefined, blank)).toHaveProperty('mcpConfig')
  expect((await getPluginMcpServers(withOptions, errors))?.['plugin:demo:example-server']).toMatchObject({
    args: ['--label=inherited', ''], env: { LABEL: 'inherited' },
  })
  const saved = await loadMcpbFile(source, pluginPath, pluginId, undefined, { label: 'new', paths: ['one', 'two'] })
  expect(saved).toHaveProperty('mcpConfig')
  expect((await getPluginMcpServers(withOptions, errors))?.['plugin:demo:example-server']).toMatchObject({
    args: ['--label=new', '', 'one', 'two'], env: { LABEL: 'new', TOKEN: '', COUNT: '0', ENABLED: 'false' },
  })
  expect(errors).toEqual([])
})

test('an omitted optional field cannot turn a valid bundle template into an empty command', async () => {
  const source = './optional-command.mcpb'
  writeBundle(source, JSON.stringify({
    ...manifest,
    user_config: { runtime: { type: 'string', title: 'Runtime', description: 'Runtime' } },
    server: { ...manifest.server, mcp_config: { command: '${user_config.runtime}' } },
  }))
  writeFileSync(join(pluginPath, '.mcp.json'), JSON.stringify({ other: { command: 'ordinary' } }))
  const plugin = await loadPlugin(source)
  const errors: PluginError[] = []
  expect(Object.keys(await getPluginMcpServers(plugin, errors) ?? {})).toEqual(['plugin:demo:other'])
  expect(errors).toHaveLength(1)
})

const protectedScalars = {
  count: { type: 'number', title: 'Count', description: 'Count', required: true, sensitive: true, min: 0, max: 5 },
  enabled: { type: 'boolean', title: 'Enabled', description: 'Enabled', required: true, sensitive: true },
} satisfies UserConfigSchema

function writeScalarBundle(source: string) {
  const mcp_config = {
    command: 'node', env: { COUNT: '${user_config.count}', ENABLED: '${user_config.enabled}' },
  }
  writeBundle(source, JSON.stringify({
    ...manifest, user_config: protectedScalars, server: { ...manifest.server, mcp_config },
  }))
}

test('protected numbers and booleans survive a cold reload, an unchanged dialog and cached activation', async () => {
  const source = './scalars.mcpb'
  writeScalarBundle(source)
  const plugin = await loadPlugin(source)
  const fields = Object.keys(protectedScalars)
  const values = buildFinalValues(fields, { count: '0', enabled: 'false' }, protectedScalars, undefined)
  expect(values).toEqual({ count: 0, enabled: false })
  const saved = await loadMcpbFile(source, pluginPath, pluginId, undefined, values)
  expect(saved).toMatchObject({
    mcpConfig: { env: { COUNT: '${user_config.count}', ENABLED: '${user_config.enabled}' } },
  })
  resetSettingsCache()
  const prompt = await loadMcpbFile(source, pluginPath, pluginId, undefined, undefined, true)
  if (!('status' in prompt)) throw new Error('Missing prompt')
  expect(prompt.validationErrors).toEqual([])
  expect(prompt.existingConfig).toEqual(values)
  const edits = buildFinalValues(fields, {}, prompt.configSchema, prompt.existingConfig)
  expect(edits).toEqual({})
  expect(await loadMcpbFile(source, pluginPath, pluginId, undefined, edits)).toHaveProperty('mcpConfig')
  const errors: PluginError[] = []
  const active = await extractMcpServersFromPlugins([plugin], errors)
  expect(active['plugin:demo:example-server']).toMatchObject({ env: { COUNT: '0', ENABLED: 'false' } })
  saveMcpServerUserConfig(pluginId, manifest.name, { count: 2.5, enabled: true }, protectedScalars)
  expect((await getPluginMcpServers(plugin, errors))?.['plugin:demo:example-server']).toMatchObject({
    env: { COUNT: '2.5', ENABLED: 'true' },
  })
  expect(errors).toEqual([])
})

test('protected scalar submissions require boolean and finite numeric input', async () => {
  const source = './invalid-scalars.mcpb'
  writeScalarBundle(source)
  for (const edit of [{ count: '2' }, { enabled: 'false' }, { count: NaN }, { count: Infinity }]) {
    const values = { count: 2, enabled: false, ...edit }
    expect(await loadMcpbFile(source, pluginPath, pluginId, undefined, values)).toMatchObject({
      status: 'needs-config',
    })
    expect(loadMcpServerUserConfig(pluginId, manifest.name)).toBeNull()
  }
})

test('legacy protected scalars are decoded by schema without rewriting or coercing invalid input', async () => {
  const source = './legacy-scalars.mcpb'
  writeScalarBundle(source)
  const plugin = await loadPlugin(source)
  const credentials = join(home, 'config', '.credentials.json')
  const slot = pluginId + '/' + manifest.name
  const legacy = JSON.stringify({
    future: 1, pluginSecrets: { [slot]: { count: '3', enabled: 'true', retired: 'fixture' } },
  })
  writeFileSync(credentials, legacy)
  expect(loadMcpServerUserConfig(pluginId, manifest.name, protectedScalars)).toEqual({
    count: 3, enabled: true, retired: 'fixture',
  })
  const errors: PluginError[] = []
  const active = await extractMcpServersFromPlugins([plugin], errors)
  expect(active['plugin:demo:example-server']).toMatchObject({ env: { COUNT: '3', ENABLED: 'true' } })
  expect(errors).toEqual([])
  expect(readFileSync(credentials, 'utf8')).toBe(legacy)
  writeFileSync(join(home, 'config', 'settings.json'), JSON.stringify({
    pluginConfigs: { [pluginId]: { mcpServers: { [manifest.name]: { count: '1', enabled: 'false' } } } },
  }))
  resetSettingsCache()
  expect(loadMcpServerUserConfig(pluginId, manifest.name, protectedScalars)).toMatchObject({ count: 3, enabled: true })
  writeFileSync(credentials, JSON.stringify({ pluginSecrets: {} }))
  expect(await loadMcpbFile(source, pluginPath, pluginId)).toMatchObject({
    status: 'needs-config', validationErrors: ['Count must be a number', 'Enabled must be a boolean'],
  })
  for (const invalid of [{ count: '2x' }, { count: '0x02' }, { count: 'Infinity' }, { count: '6' }, { enabled: 'yes' }]) {
    writeFileSync(credentials, JSON.stringify({
      pluginSecrets: { [slot]: { count: '3', enabled: 'true', ...invalid } },
    }))
    expect(await loadMcpbFile(source, pluginPath, pluginId)).toMatchObject({ status: 'needs-config' })
    const invalidErrors: PluginError[] = []
    expect(await getPluginMcpServers(plugin, invalidErrors)).toEqual({})
    expect(invalidErrors).toHaveLength(1)
  }
})

test('reconfiguration keeps omitted secrets out of plugin listings and resolves them at activation', async () => {
  const source = './protected.mcpb'
  const user_config = {
    ...protectedConfig,
    label: { type: 'string', title: 'Label', description: 'Label', required: true },
  }
  writeBundle(source, JSON.stringify({
    ...manifest, user_config,
    server: {
      ...manifest.server,
      mcp_config: { command: 'node', env: { TOKEN: '${user_config.token}', LABEL: '${user_config.label}' } },
    },
  }))
  const plugin = await loadPlugin(source)
  const original = { token: 'fake-mcpb-value', label: 'old' }
  const saved = await loadMcpbFile(source, pluginPath, pluginId, undefined, original)
  if ('status' in saved) throw new Error('Valid configuration was rejected')
  const pending = await loadMcpbFile(source, pluginPath, pluginId, undefined, undefined, true)
  if (!('status' in pending)) throw new Error('Missing configuration prompt')
  const edits = buildFinalValues(['token', 'label'], { token: '', label: 'new' }, pending.configSchema, pending.existingConfig)
  expect(edits).toEqual({ label: 'new' })
  const updated = await loadMcpbFile(source, pluginPath, pluginId, undefined, edits)
  if ('status' in updated) throw new Error('The existing token should survive an edit')
  resetSettingsCache()
  const servers = await loadPluginMcpServers(plugin)
  expect(servers?.['example-server']).toMatchObject({ args: [], env: { TOKEN: '${user_config.token}', LABEL: 'new' } })
  expect(JSON.stringify(servers)).not.toContain(original.token)
  plugin.mcpServers = servers
  const active = await getPluginMcpServers(plugin)
  expect(active?.['plugin:demo:example-server']).toMatchObject({ env: { TOKEN: original.token, LABEL: 'new' } })
})

test('an invalid final stdio command cannot replace the saved configuration', async () => {
  const source = './invalid-command.mcpb'
  writeBundle(source, JSON.stringify({
    ...manifest,
    server: { ...manifest.server, mcp_config: { command: '' } },
    user_config: { label: { type: 'string', title: 'Label', description: 'Label' } },
  }))
  await expect(loadMcpbFile(source, pluginPath, pluginId, undefined, { label: 'example' })).rejects.toThrow()
  expect(loadMcpServerUserConfig(pluginId, manifest.name)).toBeNull()
})

test('a JSON override cannot inherit the displaced bundle’s saved options', async () => {
  const source = './mixed.mcpb'
  writeBundle(source, JSON.stringify({ ...manifest, user_config: protectedConfig }))
  saveMcpServerUserConfig(pluginId, manifest.name, { token: 'fixture-bundle-value' }, protectedConfig)
  writeFileSync(join(pluginPath, 'servers.json'), JSON.stringify({
    [manifest.name]: { command: 'json-server', env: { TOKEN: '${user_config.token}' } },
  }))
  const plugin = await loadPlugin([source, './servers.json'])
  const errors: PluginError[] = []
  const active = await extractMcpServersFromPlugins([plugin], errors)
  expect(active['plugin:demo:example-server']).toMatchObject({
    command: 'json-server', env: { TOKEN: '${user_config.token}' },
  })
  expect(errors).toContainEqual(expect.objectContaining({ type: 'mcp-config-invalid' }))
  expect(await getPluginMcpServers(plugin)).toEqual(active)
})

test('bundle activation reads only current options and treats protected values as literal text', async () => {
  const source = './literal.mcpb'
  const user_config = protectedConfig
  const token = 'fixture-${UNSET_MCPB_TEST:-literal}-$&'
  saveMcpServerUserConfig(pluginId, manifest.name, { token, retired: 'fixture-retired' }, {
    ...user_config, retired: user_config.token,
  })
  const mcp_config = {
    command: 'node', env: { TOKEN: 'prefix-${user_config.token}-${MCPB_SUFFIX:-suffix}' },
  }
  writeBundle(source, JSON.stringify({ ...manifest, user_config, server: { ...manifest.server, mcp_config } }))
  const plugin = await loadPlugin(source)
  const errors: PluginError[] = []
  const active = await getPluginMcpServers(plugin, errors)
  expect(errors).toEqual([])
  expect(active?.['plugin:demo:example-server']).toMatchObject({ env: { TOKEN: `prefix-${token}-suffix` } })

  mcp_config.env.TOKEN = '${user_config.retired}'
  writeBundle(source, JSON.stringify({ ...manifest, user_config, server: { ...manifest.server, mcp_config } }))
  // Local archives can retain an old mtime when copied from a marketplace.
  utimesSync(join(pluginPath, source), new Date(0), new Date(0))
  expect(await checkMcpbChanged(source, pluginPath)).toBe(true)
  const updated = await getPluginMcpServers(plugin, errors)
  expect(updated).toEqual({})
  expect(errors).toContainEqual(expect.objectContaining({
    type: 'generic-error', error: expect.stringContaining('retired'),
  }))
  expect(JSON.stringify(errors)).not.toContain('fixture-retired')
})

test('a missing cached manifest is recreated from the original bundle', async () => {
  const source = './recover.mcpb'
  writeBundle(source, JSON.stringify(manifest))
  const original = await loadMcpbFile(source, pluginPath, pluginId)
  const cached = join(original.extractedPath, 'manifest.json')
  rmSync(cached)
  expect(await checkMcpbChanged(source, pluginPath)).toBe(true)
  const recovered = await loadMcpbFile(source, pluginPath, pluginId)
  expect(recovered).toEqual(original)
  expect(JSON.parse(readFileSync(cached, 'utf8'))).toEqual(manifest)
})

test('required configuration defers activation and survives a cached reload', async () => {
  const source = './configured.mcpb'
  writeBundle(source, JSON.stringify({
    ...manifest,
    user_config: {
      label: { type: 'string', title: 'Label', description: 'Workspace label', required: true },
    },
    server: {
      ...manifest.server,
      mcp_config: { ...manifest.server.mcp_config, env: { LABEL: '${user_config.label}' } },
    },
  }))
  const plugin = await loadPlugin(source)
  const pending = await loadMcpbFile(source, pluginPath, pluginId)
  if (!('status' in pending)) throw new Error('Expected a configuration prompt')
  expect(pending.status).toBe('needs-config')
  expect(pending.validationErrors).toEqual(['Label is required but not provided'])
  expect(await checkMcpbChanged(source, pluginPath)).toBe(false)
  const errors: PluginError[] = []
  expect(await loadPluginMcpServers(plugin, errors)).toBeUndefined()
  expect(errors).toEqual([])

  const saved = await loadMcpbFile(source, pluginPath, pluginId, undefined, { label: 'example' })
  if ('status' in saved) throw new Error('Valid configuration was rejected')
  expect(saved.extractedPath).toBe(pending.extractedPath)
  expect(saved.contentHash).toBe(pending.contentHash)
  expect(saved.mcpConfig).toMatchObject({ env: { LABEL: 'example' } })
  resetSettingsCache()
  const servers = await getPluginMcpServers(plugin, errors)
  expect(errors).toEqual([])
  expect(servers?.['plugin:demo:example-server']).toMatchObject({ env: { LABEL: 'example' } })
})

for (const [issue, text] of [
  ['invalid JSON', '{"name":'],
  ['invalid schema', JSON.stringify({ ...manifest, name: 42 })],
]) {
  test(`reports ${issue} in a bundle while retaining normal JSON servers`, async () => {
    const source = './broken.mcpb'
    writeBundle(source, text)
    writeFileSync(join(pluginPath, '.mcp.json'), JSON.stringify({
      mcpServers: { fallback: { command: 'fallback' }, shared: { command: 'default' } },
    }))
    writeFileSync(join(pluginPath, 'servers.json'), JSON.stringify({
      mcpServers: { shared: { command: 'override' } },
    }))
    const plugin = await loadPlugin([source, './servers.json'])
    const errors: PluginError[] = []
    const servers = await loadPluginMcpServers(plugin, errors)
    expect(servers).toEqual({
      fallback: { command: 'fallback', args: [] },
      shared: { command: 'override', args: [] },
    })
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({
      type: 'mcpb-invalid-manifest', plugin: 'demo', mcpbPath: source,
    })
  })
}
