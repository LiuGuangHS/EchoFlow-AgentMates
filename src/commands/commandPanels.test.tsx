import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import React from 'react'
import * as ink from '../ink.js'
import reconciler from '../ink/reconciler.js'
import { renderSync } from '../ink/root.js'
import * as analytics from '../services/analytics/index.js'
import { AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import * as auth from '../utils/auth.js'
import * as chromeSetup from '../utils/claudeInChrome/setup.js'
import * as config from '../utils/config.js'
import { env } from '../utils/env.js'
import * as ide from '../utils/ide.js'
import * as native from '../utils/nativeInstaller/index.js'
import * as git from '../utils/plugins/gitAvailability.js'
import * as counts from '../utils/plugins/installCounts.js'
import * as installed from '../utils/plugins/installedPluginsManager.js'
import * as markets from '../utils/plugins/marketplaceManager.js'
import { OFFICIAL_MARKETPLACE_NAME, OFFICIAL_MARKETPLACE_SOURCE } from '../utils/plugins/officialMarketplace.js'
import * as plugins from '../utils/plugins/pluginLoader.js'
import * as startup from '../utils/plugins/pluginStartupCheck.js'
import * as settings from '../utils/settings/settings.js'
import { call as chrome } from './chrome/chrome.js'
import { call as connectIDE } from './ide/ide.js'
import { install } from './install.js'
import { DiscoverPlugins } from './plugin/DiscoverPlugins.js'
import { ManageMarketplaces } from './plugin/ManageMarketplaces.js'
import { call as thinkBack } from './thinkback/thinkback.js'
import { call as workflows } from './workflows/workflows.js'

const noop = () => {}
let home: string
let close: (() => void) | undefined

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'command-panels-'))
  spyOn(analytics, 'logEvent').mockImplementation(noop)
  spyOn(config, 'getGlobalConfig').mockReturnValue(config.DEFAULT_GLOBAL_CONFIG)
  spyOn(settings, 'getInitialSettings').mockReturnValue({})
  spyOn(settings, 'getSettingsForSource').mockReturnValue({})
})

afterEach(async () => {
  try {
    close?.()
  } finally {
    close = undefined
    mock.restore()
    await rm(home, { recursive: true, force: true })
  }
})

function completion() {
  const { promise, resolve } = Promise.withResolvers<void>()
  const done = mock((_message?: string, _options?: unknown) => resolve())
  return { done, finished: promise }
}

// Use the CLI's own renderer. A non-TTY output stream receives complete frames.
function terminal() {
  const input = Object.assign(new PassThrough(), { isTTY: true, ref: noop, unref: noop, setRawMode: noop })
  const output = Object.assign(new PassThrough(), { columns: 160, rows: 48, isTTY: false })
  let frame = ''
  output.setEncoding('utf8')
  output.on('data', chunk => {
    const text = Bun.stripANSI(chunk).trim()
    if (text) frame = text
  })
  const store = createStore(getDefaultAppState())
  let app: ink.Instance | undefined
  close = () => {
    app?.unmount()
    input.destroy()
    output.destroy()
  }
  function render(node: React.ReactNode) {
    app = renderSync(<AppStoreContext.Provider value={store}>{node}</AppStoreContext.Provider>, {
      stdin: input as unknown as NodeJS.ReadStream,
      stdout: output as unknown as NodeJS.WriteStream,
      stderr: output as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    })
    return app
  }
  async function screen(label: string) {
    const deadline = Date.now() + 2000
    while (!frame.includes(label) && Date.now() < deadline) await Bun.sleep(10)
    expect(frame).toContain(label)
    return frame
  }
  return { render, screen, input }
}

test('/workflows explains both ways to start a run in an empty session', async () => {
  const panel = terminal()
  panel.render(await workflows(noop, { getAppState: getDefaultAppState, setAppState: noop } as never))
  const frame = await panel.screen('Dynamic workflows')
  expect(frame).toContain('No workflow runs in this session. Ask EchoFlow AgentMates to "use a workflow", or run a saved one with /<name>.')
})

for (const subscriber of [true, false]) {
  test(`/chrome explains the extension and gates its controls for subscriber=${subscriber}`, async () => {
    spyOn(chromeSetup, 'isChromeExtensionInstalled').mockResolvedValue(true)
    spyOn(auth, 'isClaudeAISubscriber').mockReturnValue(subscriber)
    spyOn(env, 'isWslEnvironment').mockReturnValue(false)
    const panel = terminal()
    panel.render(await chrome(noop))
    const frame = await panel.screen('control your browser directly from EchoFlow AgentMates.')
    expect(frame.includes('Claude in Chrome requires a claude.ai subscription.')).toBe(!subscriber)
    expect(frame.includes('Extension: Installed')).toBe(subscriber)
  })
}

for (const name of ['VS Code', 'IntelliJ IDEA']) {
  test(`/ide separates mismatched workspaces and warns only for a selectable VS Code (${name})`, async () => {
    spyOn(ide, 'isSupportedTerminal').mockReturnValue(false)
    spyOn(ide, 'detectIDEs').mockResolvedValue([
      { name, port: 1234, url: 'ws://localhost:1234', isValid: true, workspaceFolders: ['/current'] },
      { name: 'VS Code', port: 5678, url: 'ws://localhost:5678', isValid: false, workspaceFolders: ['/other'] },
    ])
    const panel = terminal()
    panel.render(await connectIDE(noop, { options: {} } as never, ''))
    const frame = await panel.screen('Found 1 other running IDE(s).')
    expect(frame).toContain(name)
    expect(frame).toContain('VS Code: /other')
    expect(frame.includes('Note: Only one EchoFlow AgentMates instance can be connected to VS Code at a time.'))
      .toBe(name === 'VS Code')
  })
}

for (const available of [false, true]) {
  test(`marketplace discovery distinguishes missing Git from organization policy (Git=${available})`, async () => {
    spyOn(markets, 'loadKnownMarketplacesConfig').mockResolvedValue({})
    spyOn(counts, 'getInstallCounts').mockResolvedValue(null)
    spyOn(git, 'checkGitAvailable').mockResolvedValue(available)
    spyOn(settings, 'getSettingsForSource').mockReturnValue({ strictKnownMarketplaces: [] })
    const panel = terminal()
    panel.render(<DiscoverPlugins error={null} setError={noop} result={null} setResult={noop} setViewState={noop} />)
    const frame = await panel.screen('Discover plugins')
    expect(frame.includes('Git is required to install marketplaces.')).toBe(!available)
    expect(frame.includes('Please install git and restart EchoFlow AgentMates.')).toBe(!available)
    expect(frame.includes('Your organization policy does not allow any external marketplaces.')).toBe(available)
  })
}

const marketplace = {
  source: OFFICIAL_MARKETPLACE_SOURCE, installLocation: '/fixture', lastUpdated: '2026-01-01T00:00:00Z',
}

for (const [autoUpdate, disabled] of [[true, false], [false, false], [true, true]] as const) {
  test(`marketplace details reflect auto-update (${autoUpdate}) and global opt-out (${disabled})`, async () => {
    spyOn(config, 'shouldSkipPluginAutoupdate').mockReturnValue(disabled)
    spyOn(markets, 'loadKnownMarketplacesConfig').mockResolvedValue({ sample: { ...marketplace, autoUpdate } })
    spyOn(markets, 'getMarketplace').mockResolvedValue({ name: 'sample', owner: { name: 'Fixture' }, plugins: [] })
    spyOn(plugins, 'loadAllPlugins').mockResolvedValue({ enabled: [], disabled: [], errors: [] })
    const panel = terminal()
    panel.render(<ManageMarketplaces targetMarketplace="sample" setViewState={noop} setResult={noop}
      exitState={{ pending: false, keyName: null }} />)
    const frame = await panel.screen('Browse plugins (0)')
    expect(frame.includes('Disable auto-update')).toBe(autoUpdate && !disabled)
    expect(frame.includes('Enable auto-update')).toBe(!autoUpdate && !disabled)
    expect(frame.includes('Auto-update enabled. EchoFlow AgentMates will automatically update this marketplace and its installed plugins.'))
      .toBe(autoUpdate && !disabled)
  })
}

for (const [key, mode, action] of [
  ['1', 'regenerate', 'create a completely new EchoFlow AgentMates year in review animation from scratch'],
  ['2', 'edit', 'modify my existing EchoFlow AgentMates year in review animation'],
  ['3', 'fix', 'fix validation or rendering errors in my existing EchoFlow AgentMates year in review animation'],
] as const) {
  test(`/think-back routes the selected ${mode} action to the skill without installing anything`, async () => {
    const dir = join(home, 'skills', 'thinkback')
    await mkdir(dir, { recursive: true })
    if (key !== '1') await writeFile(join(dir, 'year_in_review.js'), '')
    spyOn(markets, 'loadKnownMarketplacesConfig').mockResolvedValue({ [OFFICIAL_MARKETPLACE_NAME]: marketplace })
    spyOn(installed, 'isPluginInstalled').mockReturnValue(true)
    const add = spyOn(markets, 'addMarketplaceSource').mockRejectedValue(new Error('Unexpected marketplace install'))
    const refresh = spyOn(markets, 'refreshMarketplace').mockRejectedValue(new Error('Unexpected refresh'))
    const installPlugins = spyOn(startup, 'installSelectedPlugins').mockRejectedValue(new Error('Unexpected install'))
    spyOn(plugins, 'loadAllPlugins').mockResolvedValue({
      enabled: [{ name: 'thinkback', manifest: { name: 'thinkback' }, source: 'thinkback@fixture', repository: 'fixture', path: home }],
      disabled: [], errors: [],
    })
    const { done, finished } = completion()
    const panel = terminal()
    panel.render(await thinkBack(done))
    const frame = await panel.screen('Think Back on 2025 with EchoFlow AgentMates')
    expect(frame.includes("We'll create a personalized ASCII animation celebrating your journey.")).toBe(key === '1')
    expect(frame.includes('Play animation')).toBe(key !== '1')
    // The selection listener is attached in useEffect after the first paint.
    reconciler.flushPassiveEffects()
    panel.input.write(key)
    await finished
    expect(done.mock.calls).toHaveLength(1)
    const [message, options] = done.mock.calls[0]!
    expect(message).toContain(`invoke the "thinkback" skill with mode=${mode} to ${action}.`)
    expect(message).toContain('tell the user to run /think-back again to play it.')
    expect(options).toEqual({ display: 'user', shouldQuery: true })
    expect(add).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(installPlugins).not.toHaveBeenCalled()
  }, 5000)
}

for (const locked of [true, false]) {
  test(`install reports progress and persists the channel only after success (locked=${locked})`, async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof native.installLatest>>>()
    const request = spyOn(native, 'installLatest').mockReturnValue(pending.promise)
    const setup = spyOn(native, 'checkInstall').mockResolvedValue([])
    const cleanup = spyOn(native, 'cleanupNpmInstallations').mockResolvedValue({ removed: 0, warnings: [], errors: [] })
    const aliases = spyOn(native, 'cleanupShellAliases').mockResolvedValue([])
    const save = spyOn(settings, 'updateSettingsForSource').mockReturnValue({ error: null })
    const panel = terminal()
    spyOn(ink, 'render').mockImplementation(async node => panel.render(node))
    const { done, finished } = completion()
    expect(install.description).toBe('Install EchoFlow AgentMates native build')
    await install.call(done, {}, ['--force', 'stable'])
    await panel.screen('Installing EchoFlow AgentMates native build stable...')
    expect(request.mock.calls).toEqual([['stable', true]])
    expect(save).not.toHaveBeenCalled()
    pending.resolve({ lockFailed: locked, latestVersion: locked ? null : '2.3.4', wasUpdated: !locked })
    if (locked) {
      await panel.screen('Could not install - another process is currently installing EchoFlow AgentMates. Please try again in a moment.')
      expect(save).not.toHaveBeenCalled()
      expect(setup).not.toHaveBeenCalled()
      expect(cleanup).not.toHaveBeenCalled()
      expect(aliases).not.toHaveBeenCalled()
    } else {
      const frame = await panel.screen('EchoFlow AgentMates successfully installed!')
      expect(frame).toContain('Version: 2.3.4')
      expect(frame).toContain('Next: Run claude --help to get started')
      expect(save.mock.calls).toEqual([['userSettings', { autoUpdatesChannel: 'stable' }]])
      expect(setup.mock.calls).toEqual([[true]])
      expect(cleanup).toHaveBeenCalledTimes(1)
      expect(aliases).toHaveBeenCalledTimes(1)
    }
    await finished
    expect(done.mock.calls).toEqual([[
      locked ? 'EchoFlow AgentMates installation failed' : 'EchoFlow AgentMates installation completed successfully',
      { display: 'system' },
    ]])
  }, 9000)
}
