import '../../../preload.ts'
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import figures from 'figures'
import memoize from 'lodash-es/memoize.js'
import { mkdirSync, mkdtempDisposableSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import React from 'react'
import { LegacyRoot } from 'react-reconciler/constants.js'
import { getOriginalCwd, setOriginalCwd } from '../../bootstrap/state.js'
import StdinContext from '../../ink/components/StdinContext.js'
import { TerminalSizeContext } from '../../ink/components/TerminalSizeContext.js'
import { createNode, type DOMNode } from '../../ink/dom.js'
import { EventEmitter } from '../../ink/events/emitter.js'
import { InputEvent } from '../../ink/events/input-event.js'
import { FocusManager } from '../../ink/focus.js'
import { INITIAL_STATE, parseMultipleKeypresses } from '../../ink/parse-keypress.js'
import reconciler from '../../ink/reconciler.js'
import { DEFAULT_BINDINGS } from '../../keybindings/defaultBindings.js'
import { KeybindingProvider } from '../../keybindings/KeybindingContext.js'
import { parseBindings } from '../../keybindings/parser.js'
import * as connections from '../../services/mcp/MCPConnectionManager.js'
import * as operations from '../../services/plugins/pluginOperations.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import type { LoadedPlugin } from '../../types/plugin.js'
import * as config from '../../utils/config.js'
import { validateManifest } from '../../utils/dxt/helpers.js'
import * as gitignore from '../../utils/git/gitignore.js'
import * as logging from '../../utils/log.js'
import * as cache from '../../utils/plugins/cacheUtils.js'
import * as counts from '../../utils/plugins/installCounts.js'
import * as installed from '../../utils/plugins/installedPluginsManager.js'
import * as markets from '../../utils/plugins/marketplaceManager.js'
import * as mcpb from '../../utils/plugins/mcpbHandler.js'
import * as directories from '../../utils/plugins/pluginDirectories.js'
import * as flagging from '../../utils/plugins/pluginFlagging.js'
import * as installation from '../../utils/plugins/pluginInstallationHelpers.js'
import * as loader from '../../utils/plugins/pluginLoader.js'
import * as options from '../../utils/plugins/pluginOptionsStorage.js'
import * as policy from '../../utils/plugins/pluginPolicy.js'
import * as startup from '../../utils/plugins/pluginStartupCheck.js'
import { type KnownMarketplace, type PluginMarketplace, PluginMarketplaceEntrySchema } from '../../utils/plugins/schemas.js'
import * as settings from '../../utils/settings/settings.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { PluginSettings } from './PluginSettings.js'

const noop = () => {}
const marketplace: KnownMarketplace = {
  source: { source: 'directory', path: '/fixture' },
  installLocation: '/fixture',
  lastUpdated: '2026-01-01T00:00:00Z',
}
const builtin: LoadedPlugin = {
  name: 'sample', source: 'sample@builtin', repository: 'sample@builtin',
  path: '/fixture/builtin', isBuiltin: true, manifest: { name: 'sample' },
}

function entryFor(name: string) {
  return PluginMarketplaceEntrySchema().parse({
    name: 'sample', source: './plugins/sample', description: 'Provided by ' + name,
  })
}

beforeEach(() => {
  spyOn(config, 'getGlobalConfig').mockReturnValue(config.DEFAULT_GLOBAL_CONFIG)
  spyOn(settings, 'getInitialSettings').mockReturnValue({})
  spyOn(settings, 'getSettingsForSource').mockReturnValue({})
  spyOn(settings, 'getSettings_DEPRECATED').mockReturnValue({})
  spyOn(markets, 'loadKnownMarketplacesConfig').mockResolvedValue({ other: marketplace, wanted: marketplace })
  spyOn(markets, 'getMarketplace').mockImplementation(memoize(async (name: string): Promise<PluginMarketplace> => ({
    name, owner: { name: 'Fixture' }, plugins: [entryFor(name)],
  })))
  spyOn(counts, 'getInstallCounts').mockResolvedValue(null)
  spyOn(policy, 'isPluginBlockedByPolicy').mockReturnValue(false)
  spyOn(installed, 'isPluginGloballyInstalled').mockReturnValue(false)
  spyOn(installed, 'isPluginInstalled').mockReturnValue(false)
  spyOn(installed, 'loadInstalledPluginsV2').mockReturnValue({ version: 2, plugins: {} })
  spyOn(loader, 'loadAllPlugins').mockResolvedValue({ enabled: [], disabled: [], errors: [] })
  spyOn(flagging, 'getFlaggedPlugins').mockReturnValue({})
  spyOn(startup, 'getPluginEditableScopes').mockReturnValue(new Map())
  spyOn(connections, 'useMcpToggleEnabled').mockReturnValue(mock())
  spyOn(cache, 'clearAllCaches').mockImplementation(noop)
  spyOn(installation, 'installPluginFromMarketplace').mockResolvedValue({ success: false, error: 'write denied' })
})

afterEach(() => mock.restore())

function readText(node: DOMNode): string {
  if (node.nodeName === '#text') return node.nodeValue
  return node.childNodes.map(readText).join('')
}

// Keep the real Ink tree mounted across async marketplace loading and keypresses.
function openPanel(args: string, state = getDefaultAppState()) {
  const root = createNode('ink-root')
  root.focusManager = new FocusManager(() => false)
  const input = new EventEmitter()
  const stdin = {
    stdin: process.stdin, internal_eventEmitter: input, internal_querier: null,
    internal_exitOnCtrlC: false, setRawMode: noop, isRawModeSupported: false,
  }
  const done = mock<LocalJSXCommandOnDone>()
  const store = createStore(state)
  let error: unknown
  const fail = (cause: unknown) => { error = cause }
  const container = reconciler.createContainer(
    root, LegacyRoot, null, false, null, 'plugin-test', fail, fail, fail, noop, null,
  )
  function update(element: React.ReactElement | null) {
    reconciler.updateContainerSync(element, container, null, noop)
    reconciler.flushSyncWork()
  }
  update(
    <TerminalSizeContext.Provider value={{ columns: 132, rows: 48 }}>
      <AppStoreContext.Provider value={store}>
        <StdinContext.Provider value={stdin}>
          <KeybindingProvider bindings={parseBindings(DEFAULT_BINDINGS)}
            pendingChordRef={{ current: null }} pendingChord={null} setPendingChord={noop}
            activeContexts={new Set()} registerActiveContext={noop} unregisterActiveContext={noop}
            handlerRegistryRef={{ current: new Map() }}>
            <PluginSettings args={args} onComplete={done} />
          </KeybindingProvider>
        </StdinContext.Provider>
      </AppStoreContext.Provider>
    </TerminalSizeContext.Provider>,
  )
  async function waitFor(label?: string) {
    const deadline = Date.now() + 1200
    do {
      await Bun.sleep(0)
      reconciler.flushSyncWork()
      reconciler.flushPassiveEffects()
      if (error) throw error
      if (label ? readText(root).includes(label) : done.mock.calls.length > 0) break
    } while (Date.now() < deadline)
    if (label) expect(readText(root)).toContain(label)
    return readText(root)
  }
  async function press(sequence: string) {
    const [keys, pending] = parseMultipleKeypresses(INITIAL_STATE, sequence)
    const key = keys[0] ?? parseMultipleKeypresses(pending, null)[0][0]
    if (key?.kind !== 'key') throw new Error('Expected a terminal key')
    reconciler.discreteUpdates(
      event => input.emit('input', event), new InputEvent(key), undefined, undefined, undefined,
    )
    reconciler.flushSyncWork()
    await Bun.sleep(0)
  }
  return { done, store, waitFor, press, [Symbol.dispose]: () => update(null) }
}

test('a qualified install uses the requested entry and allows promotion from project scope', async () => {
  spyOn(installed, 'isPluginInstalled').mockReturnValue(true)
  using panel = openPanel('install sample@wanted')
  expect(await panel.waitFor('Plugin Details')).toContain('Provided by wanted')
  await panel.press('\r')
  await panel.waitFor('write denied')
  expect(installation.installPluginFromMarketplace).toHaveBeenCalledWith({
    pluginId: 'sample@wanted', entry: entryFor('wanted'), marketplaceName: 'wanted', scope: 'user',
  })
  expect(panel.done).not.toHaveBeenCalled()
})

test('a missing marketplace never offers a same-named plugin from another marketplace', async () => {
  using panel = openPanel('install sample@missing')
  await panel.waitFor()
  expect(panel.done.mock.calls).toEqual([['Plugin "sample" not found in marketplace "missing"']])
  expect(installation.installPluginFromMarketplace).not.toHaveBeenCalled()
})

test('direct install respects the marketplace allowlist before loading an entry', async () => {
  spyOn(settings, 'getSettingsForSource').mockReturnValue({ strictKnownMarketplaces: [] })
  using panel = openPanel('install sample@wanted')
  await panel.waitFor()
  expect(markets.getMarketplace).not.toHaveBeenCalled()
  expect(panel.done.mock.calls).toEqual([['Plugin "sample" not found in marketplace "wanted"']])
})

test('a failed target reports the load error when another marketplace succeeds', async () => {
  spyOn(logging, 'logError').mockImplementation(noop)
  spyOn(markets, 'getMarketplace').mockImplementation(memoize(async (name: string): Promise<PluginMarketplace> => {
    if (name === 'wanted') throw new Error('invalid manifest')
    return { name, owner: { name: 'Fixture' }, plugins: [entryFor(name)] }
  }))
  using panel = openPanel('install sample@wanted')
  await panel.waitFor()
  expect(panel.done.mock.calls).toEqual([["Failed to load marketplace 'wanted': invalid manifest"]])
  expect(installation.installPluginFromMarketplace).not.toHaveBeenCalled()
})

test('Escape returns to the chosen marketplace without completing or installing', async () => {
  using panel = openPanel('install sample@wanted')
  await panel.waitFor('Plugin Details')
  await panel.press('\x1b')
  await panel.waitFor('Install Plugins')
  await panel.press('\x1b')
  await panel.waitFor('Browse plugins (1)')
  expect(panel.done).not.toHaveBeenCalled()
  expect(installation.installPluginFromMarketplace).not.toHaveBeenCalled()
})

test.each(['install sample@wanted', 'manage'])('mixed plugin components show names and local paths once in %s', async args => {
  const load = spyOn(mcpb, 'loadMcpbFile').mockRejectedValue(new Error('Unexpected bundle request'))
  const entry = PluginMarketplaceEntrySchema().parse({
    name: 'sample', source: './plugins/sample',
    commands: './commands/check.md', agents: './agents/read.md',
    hooks: ['./hooks.json', { PreToolUse: [], Stop: [] }, { Stop: [] }],
    mcpServers: [
      './servers.json',
      { preview: { command: 'node', args: ['fake-private-argument'] } },
      'https://fixture.invalid/private-source.mcpb',
      './servers.json',
    ],
  })
  spyOn(markets, 'getMarketplace').mockImplementation(memoize(async (name: string): Promise<PluginMarketplace> => ({
    name, owner: { name: 'Fixture' }, plugins: [name === 'wanted' ? entry : entryFor(name)],
  })))
  if (args === 'manage') {
    const plugin: LoadedPlugin = {
      name: 'sample', source: 'sample@wanted', repository: 'sample@wanted',
      path: '/fixture/sample', manifest: { name: 'sample' }, hooksConfig: { Stop: [], PostToolUse: [] },
      mcpServers: { preview: { command: 'node', args: [] }, local: { command: 'node', args: [] } },
    }
    spyOn(loader, 'loadAllPlugins').mockResolvedValue({ enabled: [plugin], disabled: [], errors: [] })
  }
  using panel = openPanel(args)
  if (args === 'manage') {
    await panel.waitFor('sample')
    await panel.press('\r')
  }
  const details = await panel.waitFor('MCP Servers:')
  expect(details).not.toContain('[object Object]')
  expect(details).not.toContain('fake-private-argument')
  expect(details).not.toContain('private-source')
  expect(details).toContain('configured')
  expect(details).toContain('./hooks.json')
  expect(details).toContain('PreToolUse')
  expect(details.match(/\bStop\b/g)).toHaveLength(1)
  expect(details.match(/\.\/servers\.json/g)).toHaveLength(1)
  expect(details.match(/\bpreview\b/g)).toHaveLength(1)
  if (args === 'manage') {
    expect(details).toContain('sample @ wanted')
    expect(details).toContain('PostToolUse')
    expect(details).toContain('MCP Servers: preview, local')
  } else {
    expect(details).toContain('Commands: ./commands/check.md')
    expect(details).toContain('Agents: ./agents/read.md')
  }
  expect(load).not.toHaveBeenCalled()
  expect(installation.installPluginFromMarketplace).not.toHaveBeenCalled()
})

test('marketplace details show command keys and deduplicate agent paths without displaying command bodies', async () => {
  const entry = PluginMarketplaceEntrySchema().parse({
    name: 'sample', source: './plugins/sample',
    commands: { inspect: { content: 'private-command-body' } },
    agents: ['./agents/read.md', './agents/read.md'],
  })
  spyOn(markets, 'getMarketplace').mockResolvedValue({
    name: 'wanted', owner: { name: 'Fixture' }, plugins: [entry],
  })
  using panel = openPanel('install sample@wanted')
  const details = await panel.waitFor('Plugin Details')
  expect(details).toContain('Commands: inspect')
  expect(details).not.toContain('private-command-body')
  expect(details.match(/\.\/agents\/read\.md/g)).toHaveLength(1)
  expect(installation.installPluginFromMarketplace).not.toHaveBeenCalled()
})

test('installed component names merge command metadata and overlapping directories', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'plugin-components-'))
  const commandsPath = join(root.path, 'commands')
  const agentsPath = join(root.path, 'agents')
  mkdirSync(commandsPath)
  mkdirSync(agentsPath)
  writeFileSync(join(commandsPath, 'inspect.md'), 'private-file-body')
  writeFileSync(join(agentsPath, 'review.md'), 'private-agent-body')
  const plugin: LoadedPlugin = {
    name: 'sample', source: 'sample@wanted', repository: 'sample@wanted',
    path: root.path, manifest: { name: 'sample' },
    commandsPath, commandsMetadata: {
      inspect: { source: './commands/inspect.md' },
      inline: { content: 'private-inline-body' },
    },
    agentsPath, agentsPaths: [agentsPath],
  }
  spyOn(loader, 'loadAllPlugins').mockResolvedValue({ enabled: [plugin], disabled: [], errors: [] })
  using panel = openPanel('manage')
  await panel.waitFor('sample')
  await panel.press('\r')
  const details = await panel.waitFor('Installed components:')
  expect(details).toContain('Commands: inspect, inline')
  expect(details.match(/\binspect\b/g)).toHaveLength(1)
  expect(details.match(/\breview\b/g)).toHaveLength(1)
  expect(details).not.toContain('private-')
  expect(details).not.toContain(root.path)
})

test('opening an installed plugin from its marketplace allows marking and unmarking an update', async () => {
  const plugin = { ...builtin, isBuiltin: false, source: 'sample@wanted', repository: 'sample@wanted' }
  spyOn(loader, 'loadAllPlugins').mockResolvedValue({ enabled: [plugin], disabled: [], errors: [] })
  spyOn(installed, 'isPluginGloballyInstalled').mockReturnValue(true)
  spyOn(markets, 'getMarketplace').mockResolvedValue({
    name: 'wanted', owner: { name: 'Fixture' },
    plugins: [PluginMarketplaceEntrySchema().parse({
      name: 'sample', source: { source: 'github', repo: 'fixture/sample' },
    })],
  })
  using panel = openPanel('install @wanted')
  await panel.waitFor('sample')
  await panel.press('\r')
  await panel.waitFor('Mark for update')
  await panel.press('\x1b[B')
  await panel.press('\r')
  await panel.waitFor('Unmark for update')
  await panel.press('\r')
  await panel.waitFor('Mark for update')
  expect(installation.installPluginFromMarketplace).not.toHaveBeenCalled()
  expect(panel.done).not.toHaveBeenCalled()
})

test.each(['install', 'install @wanted'])('batch failure completes %s once with its reason', async args => {
  using panel = openPanel(args)
  await panel.waitFor('sample')
  await panel.press(' ')
  await panel.press('i')
  await panel.waitFor()
  expect(panel.done.mock.calls).toEqual([['Failed to install: sample (write denied)']])
  expect(panel.store.getState().plugins.needsRefresh).toBe(false)
})

test('Escape on discovery cancels once without starting installation', async () => {
  using panel = openPanel('install')
  await panel.waitFor('sample')
  await panel.press('\x1b')
  await panel.waitFor()
  expect(panel.done.mock.calls).toEqual([[]])
  expect(installation.installPluginFromMarketplace).not.toHaveBeenCalled()
})

test('a partial batch reports both outcomes and refreshes installed plugins', async () => {
  spyOn(installation, 'installPluginFromMarketplace').mockResolvedValueOnce({ success: true, message: 'installed' })
  using panel = openPanel('install')
  await panel.waitFor('sample')
  await panel.press(' ')
  await panel.press('\x1b[B')
  await panel.press(' ')
  await panel.press('i')
  await panel.waitFor()
  expect(panel.done.mock.calls).toEqual([[
    '✓ Installed 1 of 2 plugins. Failed: sample. Run /reload-plugins to activate successfully installed plugins.',
  ]])
  expect(panel.store.getState().plugins.needsRefresh).toBe(true)
})

function withPluginOptions() {
  const userConfig = {
    folder: { type: 'string', title: 'Folder', description: 'Fixture', required: true },
  } satisfies LoadedPlugin['manifest']['userConfig']
  const plugin: LoadedPlugin = {
    name: 'sample', source: 'sample@wanted', repository: 'sample@wanted',
    path: '/fixture/sample', manifest: { name: 'sample', userConfig },
  }
  spyOn(loader, 'loadAllPlugins').mockResolvedValue({ enabled: [plugin], disabled: [], errors: [] })
  spyOn(options, 'getUnconfiguredOptions').mockReturnValue(userConfig)
  spyOn(options, 'loadPluginOptions').mockReturnValue({})
  return spyOn(options, 'savePluginOptions').mockImplementation(noop)
}

test('canceling post-install options skips configuration and keeps the successful install', async () => {
  const save = withPluginOptions()
  spyOn(installation, 'installPluginFromMarketplace').mockResolvedValue({ success: true, message: 'installed' })
  using panel = openPanel('install sample@wanted')
  await panel.waitFor('Plugin Details')
  await panel.press('\x1b[B')
  await panel.press('\r')
  await panel.waitFor('Configure sample')
  await panel.press('\x1b')
  await panel.waitFor()
  expect(installation.installPluginFromMarketplace).toHaveBeenCalledWith({
    pluginId: 'sample@wanted', entry: entryFor('wanted'), marketplaceName: 'wanted', scope: 'project',
  })
  expect(save).not.toHaveBeenCalled()
  expect(panel.done.mock.calls).toEqual([['✓ Installed sample. Run /reload-plugins to apply.']])
  expect(panel.store.getState().plugins.needsRefresh).toBe(true)
})

test('canceling existing plugin options returns to details without reporting an enable', async () => {
  const save = withPluginOptions()
  using panel = openPanel('manage')
  await panel.waitFor('sample')
  await panel.press('\r')
  await panel.waitFor('Configure options')
  await panel.press('\x1b[B')
  await panel.press('\x1b[B')
  await panel.press('\r')
  await panel.waitFor('Configure sample')
  await panel.press('\x1b')
  await panel.waitFor('Configure options')
  expect(save).not.toHaveBeenCalled()
  expect(panel.done).not.toHaveBeenCalled()
  expect(panel.store.getState().plugins.needsRefresh).toBe(false)
})

function withPluginServers(mcpServers: LoadedPlugin['manifest']['mcpServers'], path = '/fixture/sample') {
  const plugin: LoadedPlugin = {
    name: 'sample', source: 'sample@wanted', repository: 'sample@wanted',
    path, manifest: { name: 'sample', mcpServers },
  }
  spyOn(loader, 'loadAllPlugins').mockResolvedValue({ enabled: [plugin], disabled: [], errors: [] })
  return spyOn(mcpb, 'loadMcpbFile').mockRejectedValue(new Error('Unexpected bundle request'))
}

async function bundleConfig() {
  const configSchema = {
    token: { type: 'string', title: 'Token', description: 'Access token', required: true, sensitive: true },
    limit: { type: 'number', title: 'Limit', description: 'Page size', min: 1 },
  } satisfies mcpb.UserConfigSchema
  const bundle = {
    manifest: await validateManifest({
      manifest_version: '0.3', name: 'sample-server', version: '1.0.0',
      description: 'Local bundle', author: { name: 'Fixture' },
      server: { type: 'node', entry_point: 'server.js', mcp_config: { command: 'node' } },
      user_config: configSchema,
    }),
    extractedPath: '/fixture/extracted', contentHash: 'fixture',
  }
  const prompt: mcpb.McpbNeedsConfigResult = {
    ...bundle, status: 'needs-config', configSchema,
    existingConfig: { token: 'fake-stored-token' }, validationErrors: [],
  }
  const saved: mcpb.McpbLoadResult = { ...bundle, mcpConfig: { command: 'node', args: [] } }
  return { prompt, saved }
}

async function selectConfigure(panel: ReturnType<typeof openPanel>) {
  await panel.waitFor('sample')
  await panel.press('\r')
  await panel.waitFor('Configure')
  await panel.press('\x1b[B')
  await panel.press('\x1b[B')
  await panel.press('\r')
}

test('Configure reports invalid MCPB input and only completes after a successful retry', async () => {
  const { prompt, saved } = await bundleConfig()
  const load = withPluginServers(['./ordinary.json', {}, './first.dxt', './second.mcpb'])
    .mockResolvedValueOnce(prompt)
    .mockResolvedValueOnce({ ...prompt, validationErrors: ['Limit must be at least 1'] })
    .mockResolvedValueOnce(prompt)
    .mockResolvedValueOnce(saved)
  using panel = openPanel('manage')
  await selectConfigure(panel)
  expect(await panel.waitFor('Configure sample-server')).not.toContain('fake-stored-token')
  await panel.press('\r')
  await panel.press('0')
  await panel.press('\r')
  const details = await panel.waitFor('sample @ wanted')
  expect(load).toHaveBeenLastCalledWith('./first.dxt', '/fixture/sample', 'sample@wanted', undefined, { limit: 0 })
  expect(panel.done.mock.calls).toEqual([])
  expect(details).toContain('Failed to save configuration: Limit must be at least 1')
  await panel.press('\r')
  await panel.waitFor('Configure sample-server')
  await panel.press('\r')
  await panel.press('2')
  await panel.press('\r')
  await panel.waitFor()
  expect(load).toHaveBeenLastCalledWith('./first.dxt', '/fixture/sample', 'sample@wanted', undefined, { limit: 2 })
  expect(panel.done.mock.calls).toEqual([['Configuration saved. Run /reload-plugins for changes to take effect.']])
})

test('Configure uses the matching legacy marketplace bundle for both the dialog and save', async () => {
  using market = mkdtempDisposableSync(join(tmpdir(), 'plugin-market-'))
  const pluginPath = join(market.path, 'sample')
  mkdirSync(pluginPath)
  mkdirSync(join(market.path, '.claude-plugin'))
  writeFileSync(join(market.path, '.claude-plugin', 'marketplace.json'), JSON.stringify({
    plugins: [
      { name: 'other', mcpServers: './other.dxt' },
      { name: 'sample', mcpServers: './legacy.mcpb' },
    ],
  }))
  const { prompt, saved } = await bundleConfig()
  const load = withPluginServers('./ordinary.json', pluginPath)
    .mockResolvedValueOnce(prompt)
    .mockResolvedValueOnce(saved)
  using panel = openPanel('manage')
  await selectConfigure(panel)
  await panel.waitFor('Configure sample-server')
  await panel.press('\r')
  await panel.press('\r')
  await panel.waitFor()
  expect(load.mock.calls).toEqual([
    ['./legacy.mcpb', pluginPath, 'sample@wanted', undefined, undefined, true],
    ['./legacy.mcpb', pluginPath, 'sample@wanted', undefined, {}],
  ])
  expect(panel.done.mock.calls).toEqual([['Configuration saved. Run /reload-plugins for changes to take effect.']])
})

test('Configure leaves a canceled bundle untouched and reports a rejected save', async () => {
  const { prompt } = await bundleConfig()
  const load = withPluginServers('./sample.mcpb')
    .mockResolvedValueOnce(prompt)
    .mockResolvedValueOnce(prompt)
    .mockRejectedValueOnce(new Error('write denied'))
  using panel = openPanel('manage')
  await selectConfigure(panel)
  await panel.waitFor('Configure sample-server')
  await panel.press('\x1b')
  await panel.waitFor('sample @ wanted')
  expect(load).toHaveBeenCalledTimes(1)
  await panel.press('\r')
  await panel.waitFor('Configure sample-server')
  await panel.press('\r')
  await panel.press('\r')
  await panel.waitFor('Failed to save configuration: write denied')
  expect(panel.done).not.toHaveBeenCalled()
})

test('a delayed Configure response cannot open a stale dialog after leaving plugin details', async () => {
  const { prompt } = await bundleConfig()
  const pending = Promise.withResolvers<mcpb.McpbNeedsConfigResult>()
  const load = withPluginServers('./sample.mcpb').mockReturnValueOnce(pending.promise)
  using panel = openPanel('manage')
  await selectConfigure(panel)
  expect(load).toHaveBeenCalledTimes(1)
  await panel.press('\x1b')
  await panel.waitFor('sample')
  await panel.press('\r')
  await panel.waitFor('sample @ wanted')
  pending.resolve(prompt)
  expect(await panel.waitFor('sample @ wanted')).not.toContain('Configure sample-server')
  expect(panel.done).not.toHaveBeenCalled()
})

test('ordinary MCP server definitions do not offer bundle configuration', async () => {
  const load = withPluginServers(['./servers.json', { preview: { command: 'node', args: [] } }])
  using panel = openPanel('manage')
  await panel.waitFor('sample')
  await panel.press('\r')
  expect(await panel.waitFor('Update now')).not.toContain('Configure')
  expect(load).not.toHaveBeenCalled()
})

test('automatic navigation keeps the builtin scope and refuses uninstall', async () => {
  spyOn(loader, 'loadAllPlugins').mockResolvedValue({ enabled: [builtin], disabled: [], errors: [] })
  spyOn(directories, 'getPluginDataDirSize').mockResolvedValue(null)
  const uninstall = spyOn(operations, 'uninstallPluginOp').mockResolvedValue({ success: false, message: 'unexpected' })
  using panel = openPanel('uninstall sample@builtin')
  await panel.waitFor('Built-in plugins cannot be updated or uninstalled.')
  expect(uninstall).not.toHaveBeenCalled()
})

test('builtin MCP children render under the plugin even when the user group is empty', async () => {
  spyOn(loader, 'loadAllPlugins').mockResolvedValue({ enabled: [builtin], disabled: [], errors: [] })
  const state = getDefaultAppState()
  state.mcp.clients = [{
    type: 'disabled', name: 'plugin:sample:preview',
    config: { type: 'sdk', name: 'preview', scope: 'dynamic', pluginSource: builtin.source },
  }]
  using panel = openPanel('manage', state)
  expect(await panel.waitFor('Built-in')).toMatch(/Built-in.*sample.*preview/)
})

test('a sourced MCP child belongs to just one of two same-named plugins', async () => {
  const installed = { ...builtin, isBuiltin: false, source: 'sample@wanted', repository: 'sample@wanted' }
  spyOn(loader, 'loadAllPlugins').mockResolvedValue({ enabled: [installed, builtin], disabled: [], errors: [] })
  const state = getDefaultAppState()
  state.mcp.clients = [{
    type: 'disabled', name: 'plugin:sample:preview',
    config: { type: 'sdk', name: 'preview', scope: 'dynamic', pluginSource: builtin.source },
  }]
  using panel = openPanel('manage', state)
  const text = await panel.waitFor('Built-in')
  expect(text).toMatch(/User.*wanted.*Built-in.*preview/)
  expect(text.match(/preview/g)).toHaveLength(1)
})

test('a failed plugin is located by full ID even without any loaded plugins', async () => {
  const state = getDefaultAppState()
  state.plugins.errors = ['other', 'wanted'].map(name => ({
    type: 'generic-error', source: 'sample@' + name, plugin: 'sample', error: name + ' load failure',
  }))
  spyOn(startup, 'getPluginEditableScopes').mockReturnValue(new Map([['sample@wanted', 'managed']]))
  using panel = openPanel('uninstall sample@wanted', state)
  const text = await panel.waitFor('wanted load failure')
  expect(text).toContain('Managed by your organization')
  expect(text).not.toContain('other load failure')
})

test('the Errors tab targets the failed marketplace even with a loaded namesake', async () => {
  const state = getDefaultAppState()
  state.plugins.errors = [{
    type: 'generic-error', source: 'sample@wanted', plugin: 'sample', error: 'wanted load failure',
  }]
  spyOn(loader, 'loadAllPlugins').mockResolvedValue({ enabled: [builtin], disabled: [], errors: [] })
  spyOn(directories, 'getPluginDataDirSize').mockResolvedValue(null)
  const uninstall = spyOn(operations, 'uninstallPluginOp').mockResolvedValue({ success: false, message: 'unexpected' })
  using panel = openPanel('install', state)
  await panel.waitFor('Discover plugins')
  await panel.press('\x1b[D')
  await panel.waitFor('wanted load failure')
  await panel.press('\r')
  await panel.waitFor('sample @ wanted (user)')
  expect(uninstall).not.toHaveBeenCalled()
})

test('an action on an empty installation reports the missing full ID', async () => {
  using panel = openPanel('disable sample@wanted')
  await panel.waitFor()
  expect(panel.done.mock.calls).toEqual([['Plugin "sample@wanted" is not installed in this project']])
})

// Exercise the real file leases and installation registry behind the Ink actions.
const readSource = settings.getSettingsForSource
const readMarkets = markets.loadKnownMarketplacesConfig
const readInstallations = installed.loadInstalledPluginsV2
const readScopes = startup.getPluginEditableScopes
const sampleId = 'sample@wanted'
const sample = { ...builtin, isBuiltin: false, source: sampleId, repository: sampleId }
const declaration = { source: marketplace.source }
const previous = {
  extraKnownMarketplaces: { wanted: declaration },
  enabledPlugins: { [sampleId]: true, 'keep@other': true },
}
const concurrent = {
  extraKnownMarketplaces: { other: { ...declaration, future: 42 } },
  enabledPlugins: { 'keep@other': false, 'new@other': ['2.0.0'] },
  future: { keep: true },
}

function writeJson(file: string, value: unknown) {
  writeFileSync(file, JSON.stringify(value))
}

function readJson(file: string) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function pluginFiles() {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'plugin-panel-'))
  const cwd = getOriginalCwd()
  const config = process.env.CLAUDE_CONFIG_DIR
  const cacheDir = process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR
  const root = join(dir.path, 'project')
  const plugins = join(dir.path, 'plugins')
  mkdirSync(plugins)
  mkdirSync(join(root, '.claude'), { recursive: true })
  const user = join(dir.path, 'settings.json')
  const project = join(root, '.claude', 'settings.json')
  const local = join(root, '.claude', 'settings.local.json')
  const registry = join(plugins, 'installed_plugins.json')
  const catalog = join(plugins, 'known_marketplaces.json')
  writeJson(user, previous)
  writeJson(catalog, { wanted: marketplace })
  spyOn(logging, 'logError').mockImplementation(noop)
  spyOn(gitignore, 'addFileGlobRuleToGitignore').mockResolvedValue(undefined)
  spyOn(settings, 'getSettingsForSource').mockImplementation((source, path) =>
    source === 'policySettings' || source === 'flagSettings' ? {} : readSource(source, path))
  spyOn(installed, 'loadInstalledPluginsV2').mockImplementation(readInstallations)
  spyOn(startup, 'getPluginEditableScopes').mockImplementation(readScopes)
  spyOn(markets, 'loadKnownMarketplacesConfig').mockImplementation(readMarkets)
  process.env.CLAUDE_CONFIG_DIR = dir.path
  process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR = plugins
  setOriginalCwd(root)
  resetSettingsCache()
  installed.clearInstalledPluginsCache()
  return {
    user, project, local, registry, catalog,
    userEntry: { scope: 'user', installPath: join(plugins, 'user') },
    projectEntry: { scope: 'project', projectPath: root, installPath: join(plugins, 'project') },
    [Symbol.dispose]() {
      setOriginalCwd(cwd)
      if (config === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = config
      if (cacheDir === undefined) delete process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR
      else process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR = cacheDir
      resetSettingsCache()
      installed.clearInstalledPluginsCache()
      dir.remove()
    },
  }
}

function publishConcurrentEdit(file: string) {
  writeJson(file, {
    ...concurrent,
    extraKnownMarketplaces: { ...concurrent.extraKnownMarketplaces, wanted: declaration },
    enabledPlugins: { ...concurrent.enabledPlugins, [sampleId]: true, 'late@wanted': true },
  })
}

test('marketplace removal keeps concurrent settings and delegates cleanup to the registry owner', async () => {
  using files = pluginFiles()
  spyOn(loader, 'loadAllPlugins').mockResolvedValue({ enabled: [sample], disabled: [], errors: [] })
  expect(settings.getSettingsForSource('userSettings')?.enabledPlugins?.['keep@other']).toBe(true)
  publishConcurrentEdit(files.user)
  using panel = openPanel('marketplace remove wanted')
  await panel.waitFor()
  expect(panel.done.mock.calls).toEqual([[`${figures.tick} Removed 1 marketplace`]])
  expect(readJson(files.user)).toEqual(concurrent)
  expect(readJson(files.catalog)).toEqual({})
})

test('marketplace confirmation shows the settings lock failure and supports retry', async () => {
  using files = pluginFiles()
  spyOn(loader, 'loadAllPlugins').mockResolvedValue({ enabled: [sample], disabled: [], errors: [] })
  using panel = openPanel('manage')
  await panel.waitFor('sample')
  await panel.press('\x1b[C')
  await panel.waitFor('1 installed')
  await panel.press('\x1b[B')
  await panel.press('r')
  await panel.waitFor('This will also uninstall')
  mkdirSync(files.user + '.lock')
  await panel.press('y')
  await panel.waitFor('Failed to update settings')
  expect(readJson(files.catalog)).toHaveProperty('wanted')
  expect(readJson(files.user)).toEqual(previous)
  expect(panel.store.getState().plugins.needsRefresh).toBe(false)
  rmdirSync(files.user + '.lock')
  await panel.press('y')
  await panel.waitFor()
  expect(panel.done.mock.calls).toEqual([[`${figures.tick} Removed 1 marketplace`]])
})

function marketplaceError() {
  const state = getDefaultAppState()
  state.plugins.errors = [{
    type: 'marketplace-load-failed', source: 'wanted', marketplace: 'wanted', reason: 'missing catalog',
  }]
  return state
}

async function openErrors(panel: ReturnType<typeof openPanel>) {
  await panel.waitFor('Discover plugins')
  await panel.press('\x1b[D')
  await panel.waitFor('missing catalog')
}

test('Errors removal edits the latest marketplace and plugin maps together', async () => {
  using files = pluginFiles()
  using panel = openPanel('install', marketplaceError())
  await openErrors(panel)
  publishConcurrentEdit(files.user)
  await panel.press('\r')
  await panel.waitFor('No plugin errors')
  expect(readJson(files.user)).toEqual(concurrent)
  expect(panel.store.getState().plugins.needsRefresh).toBe(true)
})

test('Errors removal retains the failed row on a busy settings file and retries', async () => {
  using files = pluginFiles()
  using panel = openPanel('install', marketplaceError())
  await openErrors(panel)
  mkdirSync(files.user + '.lock')
  await panel.press('\r')
  expect(await panel.waitFor('Failed to update settings')).toContain('missing catalog')
  expect(readJson(files.user)).toEqual(previous)
  expect(panel.store.getState().plugins.needsRefresh).toBe(false)
  rmdirSync(files.user + '.lock')
  await panel.press('\r')
  await panel.waitFor('No plugin errors')
  expect(readJson(files.user).enabledPlugins).toEqual({ 'keep@other': true })
})

test('Errors removal keeps both declarations when the second scope is busy', async () => {
  using files = pluginFiles()
  const settingsText = JSON.stringify(previous).replace('"wanted":{', '"wanted":{"opaqueId":9007199254740993,')
  writeFileSync(files.user, settingsText)
  writeJson(files.project, previous)
  using panel = openPanel('install', marketplaceError())
  await openErrors(panel)
  mkdirSync(files.project + '.lock')
  await panel.press('\r')
  await panel.waitFor('Failed to update settings')
  expect(readJson(files.user)).toEqual(JSON.parse(settingsText))
  expect(readFileSync(files.user, 'utf8')).toContain('9007199254740993')
  expect(readJson(files.project)).toEqual(previous)
  expect(panel.store.getState().plugins.needsRefresh).toBe(false)
  rmdirSync(files.project + '.lock')
  await panel.press('\r')
  await panel.waitFor('No plugin errors')
  expect(readJson(files.user).extraKnownMarketplaces).toEqual({})
  expect(readJson(files.project).extraKnownMarketplaces).toEqual({})
})

function failedPlugin() {
  const state = getDefaultAppState()
  state.plugins.errors = [{ type: 'generic-error', source: sampleId, plugin: 'sample', error: 'broken sample' }]
  return state
}

test('failed plugin removal preserves a remaining project installation and reports the scope error', async () => {
  using files = pluginFiles()
  const registry = { version: 2, plugins: { [sampleId]: [files.projectEntry] } }
  writeJson(files.registry, registry)
  using panel = openPanel('uninstall sample@wanted', failedPlugin())
  await panel.waitFor('sample @ wanted (user)')
  writeJson(files.project, previous)
  await panel.press('\r')
  await panel.waitFor('enabled at project scope')
  expect(readJson(files.registry)).toEqual(registry)
  expect(readJson(files.project)).toEqual(previous)
  expect(readJson(files.user)).toEqual(previous)
  expect(panel.store.getState().plugins.needsRefresh).toBe(false)
})

test.each(['user', 'registry'] as const)('failed plugin removal reports a busy %s file and keeps the project copy on retry', async target => {
  using files = pluginFiles()
  const registry = { version: 2, plugins: { [sampleId]: [files.userEntry, files.projectEntry] } }
  writeJson(files.registry, registry)
  using panel = openPanel('uninstall sample@wanted', failedPlugin())
  await panel.waitFor('sample @ wanted (user)')
  // Another writer enables the project install while the user detail is open.
  writeJson(files.project, previous)
  const lock = files[target] + '.lock'
  mkdirSync(lock)
  await panel.press('\r')
  await panel.waitFor(target === 'user' ? 'Failed to update settings' : 'Lock file is already being held')
  expect(readJson(files.registry)).toEqual(registry)
  expect(readJson(files.user)).toEqual(previous)
  expect(readJson(files.project)).toEqual(previous)
  expect(panel.store.getState().plugins.needsRefresh).toBe(false)
  rmdirSync(lock)
  await panel.press('\r')
  await panel.waitFor('Search…')
  expect(readJson(files.registry).plugins[sampleId]).toEqual([files.projectEntry])
  expect(readJson(files.project)).toEqual(previous)
  expect(readJson(files.user).enabledPlugins).toEqual({ 'keep@other': true })
  expect(panel.store.getState().plugins.needsRefresh).toBe(true)
})

test('failed plugin removal never maps a session-only reference to a user setting', async () => {
  using files = pluginFiles()
  spyOn(startup, 'getPluginEditableScopes').mockReturnValue(new Map([[sampleId, 'flag']]))
  using panel = openPanel('uninstall sample@wanted', failedPlugin())
  await panel.waitFor('broken sample')
  await panel.press('\r')
  await panel.waitFor('session-only')
  expect(readJson(files.user)).toEqual(previous)
  expect(panel.store.getState().plugins.needsRefresh).toBe(false)
})

test('failed plugin removal refuses to infer an empty registry during migration', async () => {
  using files = pluginFiles()
  const legacy = files.registry.replace('installed_plugins.json', 'installed_plugins_v2.json')
  writeJson(legacy, { version: 2, plugins: { [sampleId]: [files.projectEntry] } })
  using panel = openPanel('uninstall sample@wanted', failedPlugin())
  await panel.waitFor('broken sample')
  await panel.press('\r')
  await panel.waitFor('Pending plugin registry migration')
  expect(readJson(files.user)).toEqual(previous)
  expect(panel.store.getState().plugins.needsRefresh).toBe(false)
})

test('failed plugin removal only clears a settings-only reference in the selected scope', async () => {
  using files = pluginFiles()
  writeJson(files.project, previous)
  using panel = openPanel('uninstall sample@wanted', failedPlugin())
  await panel.waitFor('sample @ wanted (project)')
  expect(settings.getSettingsForSource('projectSettings')?.enabledPlugins?.[sampleId]).toBe(true)
  publishConcurrentEdit(files.project)
  mkdirSync(files.project + '.lock')
  await panel.press('\r')
  await panel.waitFor('Failed to update settings')
  expect(readJson(files.project).enabledPlugins[sampleId]).toBe(true)
  expect(panel.store.getState().plugins.needsRefresh).toBe(false)
  rmdirSync(files.project + '.lock')
  await panel.press('\r')
  await panel.waitFor('Search…')
  expect(readJson(files.user)).toEqual(previous)
  expect(readJson(files.project).enabledPlugins).toEqual({ ...concurrent.enabledPlugins, 'late@wanted': true })
  expect(panel.store.getState().plugins.needsRefresh).toBe(true)
})

test('project uninstall confirmation only writes the selected local override', async () => {
  using files = pluginFiles()
  writeJson(files.project, previous)
  writeJson(files.local, { enabledPlugins: { 'keep@other': true } })
  spyOn(loader, 'loadAllPlugins').mockResolvedValue({ enabled: [sample], disabled: [], errors: [] })
  using panel = openPanel('uninstall sample@wanted')
  await panel.waitFor('Disable it just for you')
  expect(settings.getSettingsForSource('localSettings')?.enabledPlugins?.['keep@other']).toBe(true)
  writeJson(files.local, concurrent)
  await panel.press('y')
  await panel.waitFor()
  expect(panel.done.mock.calls[0]?.[0]).toContain('Disabled sample')
  expect(readJson(files.local)).toEqual({
    ...concurrent, enabledPlugins: { ...concurrent.enabledPlugins, [sampleId]: false },
  })
  expect(readJson(files.project)).toEqual(previous)
})
