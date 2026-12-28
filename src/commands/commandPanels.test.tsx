import '../../preload.ts'
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import React from 'react'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import { installHandler } from '../cli/handlers/util.js'
import { CLAUDE_CODE_INSTALL_HELP, getClaudeCodeInstallHelp } from '../constants/product.js'
import * as ink from '../ink.js'
import reconciler from '../ink/reconciler.js'
import { renderSync } from '../ink/root.js'
import * as analytics from '../services/analytics/index.js'
import { AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import * as auth from '../utils/auth.js'
import * as chromeSetup from '../utils/claudeInChrome/setup.js'
import * as config from '../utils/config.js'
import * as diagnostic from '../utils/doctorDiagnostic.js'
import { env } from '../utils/env.js'
import * as exec from '../utils/execFileNoThrow.js'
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
import * as xdg from '../utils/xdg.js'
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
  home = await mkdtemp(join(os.tmpdir(), 'command-panels-'))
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
  return { render, screen, input, unmount: () => app?.unmount() }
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

test.each([
  ['@echoflow/agentmates', '@anthropic-ai/claude-code and @echoflow/agentmates'],
  ['@fixture/cli', '@anthropic-ai/claude-code and @fixture/cli'],
  ['@anthropic-ai/claude-code', '@anthropic-ai/claude-code'],
  ['', '@anthropic-ai/claude-code'],
  [undefined, '@anthropic-ai/claude-code'],
] as const)('install identifies the native CLI and npm cleanup targets for %j', (cliPackage, packages) => {
  const help = getClaudeCodeInstallHelp(cliPackage)
  expect(help.summary).toContain("Anthropic's native claude CLI")
  expect(help.description).toContain("downloads and installs Anthropic's Claude Code (claude)")
  expect(help.description).toContain('EchoFlow AgentMates (agentmates)')
  expect(help.description).toContain('stable, latest, or a specific version')
  expect(help.description).toContain(help.cleanup)
  expect(help.cleanup).toContain(`uninstall ${packages} globally with npm.`)
  expect(help.cleanup).toContain('~/.claude/local')
  expect(help.cleanup).toContain('claude shell alias')
  expect(help.force).toContain('Reinstall Claude Code')
})

test('agentmates install --help discloses cleanup for the default build', async () => {
  const output = Bun.file(join(home, 'help.txt'))
  const child = Bun.spawn([
    process.execPath, '--no-env-file', '--no-install', join(import.meta.dir, '../../bin/agentmates'), 'install', '--help',
  ], {
    cwd: home,
    env: createSandboxedTestEnvironment(home, {
      ANTHROPIC_API_KEY: 'offline-fixture-key',
      ECHOFLOW_SKIP_DOTENV: '1',
      CLAUDE_CODE_SIMPLE: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
      DISABLE_TELEMETRY: '1',
    }),
    stdout: output,
    stderr: 'pipe',
    timeout: 15_000,
  })
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
  expect(code, stderr).toBe(0)
  const help = (await output.text()).replace(/\s+/g, ' ')
  expect(help).toContain('Usage: agentmates install [options] [target]')
  expect(help).toContain(CLAUDE_CODE_INSTALL_HELP.description.replace(/\s+/g, ' '))
  expect(help).toContain('uninstall @anthropic-ai/claude-code and @echoflow/agentmates globally with npm.')
  expect(help).toContain('--force Reinstall Claude Code')
}, 20_000)

for (const outcome of ['success', 'locked', 'download failed', 'cleanup incomplete']) {
  test(`install reports the Claude Code result and only cleans up after installation (${outcome})`, async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof native.installLatest>>>()
    const request = spyOn(native, 'installLatest').mockReturnValue(pending.promise)
    const setup = spyOn(native, 'checkInstall').mockResolvedValue([])
    const cleanup = spyOn(native, 'cleanupNpmInstallations').mockResolvedValue({
      removed: 0,
      warnings: [],
      errors: outcome === 'cleanup incomplete' ? ['Failed to remove global npm installation of @echoflow/agentmates'] : [],
    })
    const aliases = spyOn(native, 'cleanupShellAliases').mockResolvedValue([])
    const save = spyOn(settings, 'updateSettingsForSource').mockReturnValue({ error: null })
    const panel = terminal()
    spyOn(ink, 'render').mockImplementation(async node => panel.render(node))
    const { done, finished } = completion()
    await install.call(done, {}, ['--force', 'stable'])
    const progress = await panel.screen('Installing Claude Code (stable) as claude')
    expect(install.description).toContain("Anthropic's Claude Code (claude)")
    expect(progress).toContain('EchoFlow AgentMates (agentmates)')
    expect(progress.replace(/\s+/g, ' ')).toContain(CLAUDE_CODE_INSTALL_HELP.cleanup)
    expect(request.mock.calls).toEqual([['stable', true]])
    expect(save).not.toHaveBeenCalled()
    expect(cleanup).not.toHaveBeenCalled()
    expect(aliases).not.toHaveBeenCalled()
    if (outcome === 'download failed') {
      pending.reject(new Error('Failed to download binary'))
    } else {
      const locked = outcome === 'locked'
      pending.resolve({ lockFailed: locked, latestVersion: locked ? null : '2.3.4', wasUpdated: !locked })
    }
    const failed = outcome === 'locked' || outcome === 'download failed'
    if (failed) {
      const frame = await panel.screen('Claude Code installation failed')
      expect(frame).toContain('agentmates install --help')
      expect(frame).not.toContain('--force')
      expect(frame).toContain(outcome === 'locked'
        ? 'Another process is installing Claude Code. Please try again in a moment.'
        : 'Failed to download binary')
      expect(save).not.toHaveBeenCalled()
      expect(setup).not.toHaveBeenCalled()
      expect(cleanup).not.toHaveBeenCalled()
      expect(aliases).not.toHaveBeenCalled()
    } else {
      const frame = await panel.screen('Claude Code successfully installed!')
      const location = env.platform === 'win32' ? join(os.homedir(), '.local', 'bin', 'claude.exe') : '~/.local/bin/claude'
      expect(frame).toContain('Version: 2.3.4')
      expect(frame).toContain(`Location: ${location}`)
      expect(frame).toContain('Next: Run claude --help to get started')
      expect(frame.includes('Cleanup was incomplete')).toBe(outcome === 'cleanup incomplete')
      expect(save.mock.calls).toEqual([['userSettings', { autoUpdatesChannel: 'stable' }]])
      expect(setup.mock.calls).toEqual([[true]])
      expect(cleanup).toHaveBeenCalledTimes(1)
      expect(aliases).toHaveBeenCalledTimes(1)
    }
    await finished
    expect(done.mock.calls).toEqual([[
      failed ? 'Claude Code installation failed' : 'Claude Code installation completed successfully',
      { display: 'system', exitCode: failed ? 1 : 0 },
    ]])
  }, 9000)
}

async function installationFixture(pause?: (stage: 'npm' | 'alias') => Promise<void>) {
  const bin = join(home, '.local', 'bin')
  const launcher = join(bin, env.platform === 'win32' ? 'claude.exe' : 'claude')
  const local = join(home, '.claude', 'local')
  const oldCommand = join(local, 'claude')
  const shellConfig = join(home, '.bashrc')
  const alias = `alias claude='${oldCommand}'\n`
  await mkdir(bin, { recursive: true })
  await mkdir(local, { recursive: true })
  await writeFile(oldCommand, '#!/usr/bin/env bun\nconsole.log("legacy CLI")\n', { mode: 0o755 })
  await writeFile(shellConfig, alias)

  spyOn(await import('../setup.js'), 'setup').mockResolvedValue(undefined)
  spyOn(diagnostic, 'getCurrentInstallationType').mockResolvedValue('npm-local')
  spyOn(xdg, 'getUserBinDir').mockReturnValue(bin)
  spyOn(native, 'installLatest').mockResolvedValue({ latestVersion: '2.3.4', wasUpdated: true })
  const cleanup = spyOn(native, 'cleanupNpmInstallations').mockImplementation(async () => {
    await rm(local, { recursive: true })
    await pause?.('npm')
    return { removed: 1, errors: [], warnings: [] }
  })
  const aliases = spyOn(native, 'cleanupShellAliases').mockImplementation(async () => {
    await pause?.('alias')
    await writeFile(shellConfig, '')
    return []
  })
  const save = spyOn(settings, 'updateSettingsForSource').mockReturnValue({ error: null })
  const exit = spyOn(process, 'exit').mockImplementation(() => undefined as never)
  const panel = terminal()
  spyOn(ink, 'render').mockImplementation(async node => panel.render(node))

  async function expectPreserved() {
    expect(cleanup).not.toHaveBeenCalled()
    expect(aliases).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    expect(await Bun.file(shellConfig).text()).toBe(alias)
    const old = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', oldCommand], {
      cwd: home,
      env: createSandboxedTestEnvironment(home, { ANTHROPIC_API_KEY: 'offline-fixture-key' }),
    })
    expect(old.exitCode).toBe(0)
    expect(old.stdout.toString().trim()).toBe('legacy CLI')
  }
  return { launcher, oldCommand, shellConfig, panel, exit, cleanup, aliases, save, expectPreserved }
}

function mockNpmUninstall(prefix: string) {
  spyOn(os, 'homedir').mockReturnValue(home)
  expect(os.homedir()).toBe(home)
  return spyOn(exec, 'execFileNoThrowWithCwd').mockImplementation(async (file, args) => {
    expect(file).toBe('npm')
    if (args[0] === 'config') return { code: 0, stdout: prefix, stderr: '' }
    const stderr = args[2] === '@anthropic-ai/claude-code' ? 'npm error code ENOTEMPTY' : 'npm ERR! code E404'
    return { code: 1, stdout: '', stderr }
  })
}

test.skipIf(process.platform === 'win32')('install preserves the native launcher when npm shares ~/.local and reports ENOTEMPTY', async () => {
  const fixture = await installationFixture()
  fixture.cleanup.mockRestore()
  const prefix = join(home, '.local')
  mockNpmUninstall(prefix)
  const versions = join(prefix, 'share', 'claude', 'versions')
  await mkdir(versions, { recursive: true })
  await writeFile(join(versions, '2.3.4'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const target = '../share/claude/versions/2.3.4'
  await symlink(target, fixture.launcher)

  await installHandler('stable', {})
  expect(await readlink(fixture.launcher)).toBe(target)
  expect(fixture.exit.mock.calls).toEqual([[0]])
  expect(await fixture.panel.screen('Claude Code successfully installed!')).toContain('Cleanup was incomplete')
  expect(await Bun.file(fixture.oldCommand).exists()).toBe(false)
  expect(await Bun.file(fixture.shellConfig).text()).toBe('')
}, 9000)

test.skipIf(process.platform === 'win32')('install fallback removes only links owned by the npm package being uninstalled', async () => {
  const prefix = join(home, 'npm')
  const bin = join(prefix, 'bin')
  const launcher = join(bin, 'claude')
  await mkdir(bin, { recursive: true })
  mockNpmUninstall(prefix)
  spyOn(xdg, 'getUserBinDir').mockReturnValue(home)
  await writeFile(join(home, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })

  const other = '../lib/node_modules/@anthropic-ai/claude-code-other/cli.js'
  await symlink(other, launcher)
  expect((await native.cleanupNpmInstallations()).removed).toBe(0)
  expect(await readlink(launcher)).toBe(other)
  await rm(launcher)
  await symlink('../lib/node_modules/@anthropic-ai/claude-code/cli.js', launcher)
  const result = await native.cleanupNpmInstallations()
  expect(result.removed).toBe(1)
  expect(result.warnings).toHaveLength(1)
  await expect(readlink(launcher)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('install keeps the old CLI and alias if npm removes the verified launcher', async () => {
  const fixture = await installationFixture()
  fixture.cleanup.mockRestore()
  await writeFile(fixture.launcher, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  mockNpmUninstall(join(home, '.local')).mockImplementationOnce(async () => {
    await rm(fixture.launcher)
    return { code: 0, stdout: '', stderr: '' }
  })
  await installHandler('stable', {})
  expect(fixture.exit.mock.calls).toEqual([[1]])
  expect(await fixture.panel.screen('Claude Code installation failed')).toContain('Missing or invalid claude launcher after npm cleanup')
  expect(await Bun.file(fixture.oldCommand).exists()).toBe(true)
  expect(await Bun.file(fixture.shellConfig).text()).toContain(fixture.oldCommand)
  expect(fixture.aliases).not.toHaveBeenCalled()
  expect(fixture.save).not.toHaveBeenCalled()
}, 9000)

test('install rejects a missing launcher and cleans up once on a successful retry with a PATH note', async () => {
  const fixture = await installationFixture()
  await installHandler('stable', {})
  expect(fixture.exit.mock.calls).toEqual([[1]])
  await fixture.expectPreserved()
  const error = await fixture.panel.screen('Claude Code installation failed')
  expect(error).toContain(env.platform === 'win32' ? 'missing or invalid' : 'command not found')
  expect(error).not.toContain('successfully installed')

  await writeFile(fixture.launcher, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  await installHandler('stable', {})
  expect(fixture.exit.mock.calls).toEqual([[1], [0]])
  const success = await fixture.panel.screen('Claude Code successfully installed!')
  expect(success).toContain('not in your PATH')
  expect(fixture.cleanup).toHaveBeenCalledTimes(1)
  expect(fixture.aliases).toHaveBeenCalledTimes(1)
  expect(fixture.save.mock.calls).toEqual([['userSettings', { autoUpdatesChannel: 'stable' }]])
}, 12_000)

test('install preserves the old CLI when the launcher points to a missing binary', async () => {
  const fixture = await installationFixture()
  if (env.platform === 'win32') {
    await writeFile(fixture.launcher, '')
  } else {
    await symlink('../missing-version', fixture.launcher)
  }
  await installHandler('latest', { force: true })
  expect(fixture.exit.mock.calls).toEqual([[1]])
  await fixture.expectPreserved()
  const frame = await fixture.panel.screen('Claude Code installation failed')
  expect(frame).toContain('missing or invalid')
}, 9000)

test('install preserves the old CLI when launcher verification throws', async () => {
  const fixture = await installationFixture()
  spyOn(native, 'checkInstall').mockRejectedValue(new Error('fixture verification failed'))
  await installHandler('stable', {})
  expect(fixture.exit.mock.calls).toEqual([[1]])
  await fixture.expectPreserved()
  expect(await fixture.panel.screen('Claude Code installation failed')).toContain('fixture verification failed')
}, 9000)

test('install ignores a successful verification that arrives after cancellation', async () => {
  const fixture = await installationFixture()
  const verification = Promise.withResolvers<native.SetupMessage[]>()
  spyOn(native, 'checkInstall').mockReturnValue(verification.promise)
  const running = installHandler('stable', {})
  await fixture.panel.screen('Setting up the claude launcher')
  fixture.panel.unmount()
  verification.resolve([])
  await verification.promise
  await fixture.expectPreserved()
  await running
  expect(fixture.exit.mock.calls).toEqual([[1]])
})

test.each(['npm', 'alias'])('install waits for alias cleanup after unmount during %s cleanup', async stage => {
  const paused = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const fixture = await installationFixture(async current => {
    if (current !== stage) return
    paused.resolve()
    await resume.promise
  })
  await writeFile(fixture.launcher, '#!/bin/sh\nexit 0\n', { mode: 0o755 })

  const running = installHandler('stable', {})
  await paused.promise
  fixture.panel.unmount()
  await Bun.sleep(0)
  const earlyExits = fixture.exit.mock.calls.length
  resume.resolve()
  await running
  expect({
    earlyExits,
    aliases: fixture.aliases.mock.calls.length,
    shellConfig: await Bun.file(fixture.shellConfig).text(),
  }).toEqual({ earlyExits: 0, aliases: 1, shellConfig: '' })
  expect(fixture.save).not.toHaveBeenCalled()
  expect(fixture.exit.mock.calls).toEqual([[1]])
})

test('an npm install checks the native launcher only when explicitly requested or configured', async () => {
  spyOn(xdg, 'getUserBinDir').mockReturnValue(home)
  spyOn(diagnostic, 'getCurrentInstallationType').mockResolvedValue('npm-local')
  expect(await native.checkInstall()).toEqual([])
  expect(await native.checkInstall(true)).toContainEqual(expect.objectContaining({ type: 'error' }))
  spyOn(config, 'getGlobalConfig').mockReturnValue({ ...config.DEFAULT_GLOBAL_CONFIG, installMethod: 'native' })
  expect(await native.checkInstall()).toContainEqual(expect.objectContaining({ type: 'error' }))
})

test.each(['development', 'disabled checks'])('install still verifies the launcher with %s', async mode => {
  spyOn(xdg, 'getUserBinDir').mockReturnValue(home)
  spyOn(diagnostic, 'getCurrentInstallationType').mockResolvedValue(mode === 'development' ? 'development' : 'native')
  const previous = process.env.DISABLE_INSTALLATION_CHECKS
  try {
    process.env.DISABLE_INSTALLATION_CHECKS = mode === 'development' ? '0' : '1'
    expect(await native.checkInstall()).toEqual([])
    expect(await native.checkInstall(true)).toContainEqual(expect.objectContaining({ type: 'error' }))
  } finally {
    if (previous === undefined) delete process.env.DISABLE_INSTALLATION_CHECKS
    else process.env.DISABLE_INSTALLATION_CHECKS = previous
  }
})
