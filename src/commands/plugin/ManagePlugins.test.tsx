import '../../../preload.ts'
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import figures from 'figures'
import { deepStrictEqual } from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import React from 'react'
import reconciler from '../../ink/reconciler.js'
import { createRoot } from '../../ink/root.js'
import { DEFAULT_BINDINGS } from '../../keybindings/defaultBindings.js'
import { KeybindingProvider } from '../../keybindings/KeybindingContext.js'
import { parseBindings } from '../../keybindings/parser.js'
import * as connections from '../../services/mcp/MCPConnectionManager.js'
import * as operations from '../../services/plugins/pluginOperations.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import type { LoadedPlugin } from '../../types/plugin.js'
import * as config from '../../utils/config.js'
import * as markets from '../../utils/plugins/marketplaceManager.js'
import * as mcpb from '../../utils/plugins/mcpbHandler.js'
import * as flagging from '../../utils/plugins/pluginFlagging.js'
import * as installation from '../../utils/plugins/pluginInstallationHelpers.js'
import * as loader from '../../utils/plugins/pluginLoader.js'
import * as policy from '../../utils/plugins/pluginPolicy.js'
import * as startup from '../../utils/plugins/pluginStartupCheck.js'
import { PluginMarketplaceEntrySchema } from '../../utils/plugins/schemas.js'
import * as settings from '../../utils/settings/settings.js'
import { withTimeout } from '../../utils/sleep.js'
import { ManagePlugins } from './ManagePlugins.js'
import type { ViewState } from './types.js'

const noop = () => {}

afterEach(() => mock.restore())

test.each(['directories', 'manifest files'])('Enter opens the selected marketplace instance and reads %s', async source => {
  spyOn(config, 'getGlobalConfig').mockReturnValue(config.DEFAULT_GLOBAL_CONFIG)
  spyOn(settings, 'getInitialSettings').mockReturnValue({})
  spyOn(settings, 'getSettingsForSource').mockReturnValue({})
  spyOn(settings, 'getSettings_DEPRECATED').mockReturnValue({})
  const write = spyOn(settings, 'updateSettingsForSource').mockReturnValue({ error: new Error('Read only') })
  const install = spyOn(installation, 'installPluginFromMarketplace').mockRejectedValue(new Error('Unexpected install'))
  const bundle = spyOn(mcpb, 'loadMcpbFile').mockRejectedValue(new Error('Unexpected bundle load'))
  const disable = spyOn(operations, 'disablePluginOp').mockRejectedValue(new Error('Unexpected disable'))

  using root = mkdtempDisposableSync(join(tmpdir(), 'plugin-details-'))
  const path = join(root.path, 'wanted', 'sample')
  function component(relativePath: string) {
    const file = join(path, relativePath)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, 'private-component-body')
  }
  component('commands/inspect.md')
  component('commands/preview.md')
  component('commands/ignored.txt')
  component('private-named-command.md')
  component('extra/commands/audit.md')
  component('agents/review.md')
  component('agents/ignored.md/nested.md')
  component('extra/agents/triage.md')
  component('other/agents/triage.md')
  component('skills/diagnose/SKILL.md')
  component('skills/ignored/README.md')
  component('skills/invalid/SKILL.md/nested.md')
  component('extra/skills/repair/SKILL.md')
  if (source === 'manifest files') {
    mkdirSync(join(path, '.claude-plugin'))
    writeFileSync(join(path, '.claude-plugin/plugin.json'), JSON.stringify({
      name: 'sample',
      commands: './commands/preview.md',
      agents: ['./agents/review.md'],
    }))
  }

  const alpha: LoadedPlugin = {
    name: 'sample', source: 'sample@alpha', repository: 'sample@alpha',
    path: join(root.path, 'alpha', 'sample'), manifest: { name: 'sample' },
    commandsMetadata: { wrongSource: { content: 'private-alpha' } },
  }
  // Use real directory discovery, then supply the additional paths of a merged installation.
  const { plugin, errors } = await loader.createPluginFromPath(path, 'sample@wanted', true, 'sample')
  expect(errors).toEqual([])
  if (source === 'manifest files') {
    expect(plugin.commandsPaths).toEqual([join(path, 'commands/preview.md')])
    expect(plugin.agentsPaths).toEqual([join(path, 'agents/review.md')])
  }
  const wanted: LoadedPlugin = {
    ...plugin,
    commandsMetadata: {
      inline: { content: 'private-inline' },
      inspect: { source: './private-named-command.md' },
    },
    commandsPaths: [
      ...(plugin.commandsPaths ?? []),
      join(path, 'extra/commands'),
      join(path, 'commands/ignored.txt'),
      join(path, 'private-named-command.md'),
    ],
    agentsPaths: [...(plugin.agentsPaths ?? []), join(path, 'extra/agents'), join(path, 'other/agents')],
    skillsPaths: [join(path, 'extra/skills')],
  }
  spyOn(flagging, 'getFlaggedPlugins').mockReturnValue({})
  spyOn(startup, 'getPluginEditableScopes').mockReturnValue(new Map())
  spyOn(policy, 'isPluginBlockedByPolicy').mockReturnValue(false)
  spyOn(operations, 'getPluginInstallationFromV2').mockReturnValue({ scope: 'user' })
  spyOn(connections, 'useMcpToggleEnabled').mockReturnValue(mock())
  spyOn(loader, 'loadAllPlugins').mockResolvedValue({ enabled: [alpha, wanted], disabled: [], errors: [] })
  const marketplace = spyOn(markets, 'getMarketplace').mockResolvedValue({
    name: 'wanted', owner: { name: 'Fixture' },
    plugins: [PluginMarketplaceEntrySchema().parse({ name: 'sample', source: './sample' })],
  })

  const back = Promise.withResolvers<ViewState>()
  const setViewState = mock((state: ViewState) => back.resolve(state))
  const setResult = mock()
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop, ref: noop, unref: noop })
  const stdout = Object.assign(new PassThrough(), { columns: 144, rows: 48, isTTY: false })
  let frame = ''
  let next = Promise.withResolvers<void>()
  function onFrame(chunk: string) {
    const text = Bun.stripANSI(chunk).trim()
    if (!text) return
    frame = text
    next.resolve()
    next = Promise.withResolvers<void>()
  }
  stdout.setEncoding('utf8').on('data', onFrame)
  async function screen(label: string) {
    while (!frame.includes(label)) {
      await withTimeout(next.promise, 1500, 'Expected ' + label + ' in ' + frame)
    }
    return frame
  }
  function press(key: string) {
    reconciler.flushPassiveEffects()
    stdin.write(key)
  }

  const panel = await createRoot({ stdin, stdout, stderr: stdout, exitOnCtrlC: false, patchConsole: false })
  try {
    panel.render(
      <AppStoreContext.Provider value={createStore(getDefaultAppState())}>
        <KeybindingProvider bindings={parseBindings(DEFAULT_BINDINGS)}
          pendingChordRef={{ current: null }} pendingChord={null} setPendingChord={noop}
          activeContexts={new Set()} registerActiveContext={noop} unregisterActiveContext={noop}
          handlerRegistryRef={{ current: new Map() }}>
          <ManagePlugins setViewState={setViewState} setResult={setResult} />
        </KeybindingProvider>
      </AppStoreContext.Provider>,
    )
    const selected = figures.pointer + ' sample Plugin · wanted'
    expect(await screen(figures.pointer + ' sample Plugin · alpha')).toContain('sample Plugin · wanted')
    press('\x1b[B')
    await screen(selected)
    expect(marketplace).not.toHaveBeenCalled()
    press('\r')
    const details = await screen('Installed components:')
    deepStrictEqual(marketplace.mock.calls, [['wanted']])
    expect(details).toContain('sample @ wanted')
    expect(details).toContain('Scope: user')
    expect(details).toContain('Status: Enabled')
    expect(details).toMatch(/Commands: inline, inspect, preview, audit\s*$/m)
    expect(details).toMatch(/Agents: review, triage\s*$/m)
    expect(details).toMatch(/Skills: diagnose, repair\s*$/m)
    expect(details).not.toMatch(/wrongSource|private-|ignored|invalid|nested/)
    expect(details).not.toContain(root.path)

    press('\x1b')
    expect(await screen(selected)).not.toContain('Installed components:')
    expect(setViewState).not.toHaveBeenCalled()
    press('\x1b')
    expect(await withTimeout(back.promise, 1500, 'Escape did not return to the plugin menu')).toEqual({ type: 'menu' })
    expect(setViewState).toHaveBeenCalledTimes(1)
    expect(setResult).not.toHaveBeenCalled()
    expect(disable).not.toHaveBeenCalled()
    expect(install).not.toHaveBeenCalled()
    expect(bundle).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
  } finally {
    try {
      panel.unmount()
      await panel.waitUntilExit()
    } finally {
      stdout.off('data', onFrame)
      stdin.destroy()
      stdout.destroy()
    }
  }
  expect(stdin.listenerCount('readable')).toBe(0)
})
