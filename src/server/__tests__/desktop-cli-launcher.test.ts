import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'

import {
  buildWindowsLauncherWrapper,
  ensureDesktopCliLauncherInstalled,
  getDesktopCliCommandName,
} from '../services/desktopCliLauncherService.js'

const isWindows = process.platform === 'win32'
const unixOnly = isWindows ? it.skip : it

const ORIGINAL_HOME = process.env.HOME
const ORIGINAL_USERPROFILE = process.env.USERPROFILE
const ORIGINAL_SHELL = process.env.SHELL
const ORIGINAL_PATH = process.env.PATH
const ORIGINAL_CLAUDE_CLI_PATH = process.env.CLAUDE_CLI_PATH
const ORIGINAL_CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR

describe('ensureDesktopCliLauncherInstalled', () => {
  let tempHome = ''
  let tempSourceDir = ''

  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), 'desktop-cli-home-'))
    tempSourceDir = await mkdtemp(join(tmpdir(), 'desktop-cli-source-'))
    process.env.HOME = tempHome
    process.env.USERPROFILE = tempHome
    process.env.SHELL = '/bin/zsh'
    process.env.PATH = ''
    delete process.env.CLAUDE_CONFIG_DIR
  })

  afterEach(async () => {
    if (ORIGINAL_HOME === undefined) {
      delete process.env.HOME
    } else {
      process.env.HOME = ORIGINAL_HOME
    }

    if (ORIGINAL_USERPROFILE === undefined) {
      delete process.env.USERPROFILE
    } else {
      process.env.USERPROFILE = ORIGINAL_USERPROFILE
    }

    if (ORIGINAL_SHELL === undefined) {
      delete process.env.SHELL
    } else {
      process.env.SHELL = ORIGINAL_SHELL
    }

    if (ORIGINAL_PATH === undefined) {
      delete process.env.PATH
    } else {
      process.env.PATH = ORIGINAL_PATH
    }

    if (ORIGINAL_CLAUDE_CLI_PATH === undefined) {
      delete process.env.CLAUDE_CLI_PATH
    } else {
      process.env.CLAUDE_CLI_PATH = ORIGINAL_CLAUDE_CLI_PATH
    }

    if (ORIGINAL_CLAUDE_CONFIG_DIR === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR
    } else {
      process.env.CLAUDE_CONFIG_DIR = ORIGINAL_CLAUDE_CONFIG_DIR
    }

    await rm(tempHome, { recursive: true, force: true })
    await rm(tempSourceDir, { recursive: true, force: true })
  })

  unixOnly('installs a launcher wrapper in the user bin dir and configures PATH', async () => {
    const sourcePath = join(tempSourceDir, 'agentmates-sidecar')
    await writeFile(sourcePath, '#!/bin/sh\necho desktop-sidecar\n', 'utf8')
    await chmod(sourcePath, 0o755)
    process.env.CLAUDE_CLI_PATH = sourcePath

    const status = await ensureDesktopCliLauncherInstalled()
    const launcherPath = join(tempHome, '.local', 'bin', 'agentmates')
    const shellConfigPath = join(tempHome, '.zshrc')

    expect(status.supported).toBe(true)
    expect(status.installed).toBe(true)
    expect(status.command).toBe('agentmates')
    expect(status.launcherPath).toBe(launcherPath)
    expect(status.availableInNewTerminals).toBe(true)
    expect(status.needsTerminalRestart).toBe(true)
    expect(status.configTarget).toBe(shellConfigPath)

    const launcher = await readFile(launcherPath, 'utf8')
    expect(launcher).toContain(`SIDECAR='${sourcePath}'`)
    expect(launcher).toContain('cli --app-root "$APP_ROOT" "$@"')
    expect(launcher).toContain('/usr/bin/script -q /dev/null')
    expect(await readFile(shellConfigPath, 'utf8')).toContain(
      'export PATH="$HOME/.local/bin:$PATH"',
    )
  })

  unixOnly('keeps installed CLI wrappers usable before and after the first launch of an in-place upgrade', async () => {
    const unpacked = join(tempSourceDir, '中文 install', 'app.asar.unpacked')
    const previousDirectory = join(unpacked, 'src-tauri', 'binaries')
    const executable = 'agentmates-sidecar-x86_64-unknown-linux-gnu'
    process.env.CLAUDE_CLI_PATH = join(previousDirectory, executable)
    process.env.CLAUDE_CONFIG_DIR = join(tempHome, 'portable config')
    await mkdir(previousDirectory, { recursive: true })
    await writeFile(process.env.CLAUDE_CLI_PATH, '#!/bin/sh\necho previous\n', { mode: 0o755 })
    const { launcherPath } = await ensureDesktopCliLauncherInstalled()
    const launch = () => spawnSync(launcherPath!, ['a b', '--flag'], {
      env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8',
    })
    expect(launch().stdout).toBe('previous\n')

    // Replace the installation with the layout declared by the current desktop package.
    const manifest = JSON.parse(await readFile(join(import.meta.dir, '../../../desktop/package.json'), 'utf8'))
    const binaries = manifest.build.files.find((entry: { from?: string }) => entry.from === 'resources/binaries')
    const nextDirectory = join(unpacked, binaries.to)
    await rename(previousDirectory, join(tempSourceDir, 'previous'))
    await mkdir(nextDirectory, { recursive: true })
    await writeFile(join(nextDirectory, executable), '#!/bin/sh\nprintf "%s\\n" "$CLAUDE_CONFIG_DIR" "$@"\n', { mode: 0o755 })
    const expected = [process.env.CLAUDE_CONFIG_DIR, 'cli', '--app-root', previousDirectory, 'a b', '--flag', ''].join('\n')
    expect(launch()).toMatchObject({ status: 0, stdout: expected })
    process.env.CLAUDE_CLI_PATH = join(nextDirectory, executable)
    for (let startup = 0; startup < 2; startup++) {
      expect((await ensureDesktopCliLauncherInstalled()).lastError).toBeNull()
      expect(launch()).toMatchObject({ status: 0, stdout: expected })
    }
    const config = await readFile(join(tempHome, '.zshrc'), 'utf8')
    expect(config.match(/# >>> AgentMates PATH >>>/g)).toHaveLength(1)
  })

  unixOnly('pins portable config dir in the installed launcher wrapper', async () => {
    const sourcePath = join(tempSourceDir, 'agentmates-sidecar')
    const portableDir = join(tempHome, 'portable-config')
    await writeFile(sourcePath, '#!/bin/sh\necho desktop-sidecar\n', 'utf8')
    await chmod(sourcePath, 0o755)
    process.env.CLAUDE_CLI_PATH = sourcePath
    process.env.CLAUDE_CONFIG_DIR = portableDir

    await ensureDesktopCliLauncherInstalled()

    const launcher = await readFile(join(tempHome, '.local', 'bin', 'agentmates'), 'utf8')
    expect(launcher).toContain(`export CLAUDE_CONFIG_DIR='${portableDir}'`)
  })

  it('uses a Windows cmd launcher so portable env can be injected', () => {
    expect(getDesktopCliCommandName('win32')).toBe('agentmates.cmd')

    process.env.CLAUDE_CONFIG_DIR = 'C:\\Portable\\ClaudeConfig'
    const wrapper = buildWindowsLauncherWrapper('C:\\Apps\\cc-haha\\agentmates-sidecar.exe')

    expect(wrapper).toContain('set "CLAUDE_CONFIG_DIR=C:\\Portable\\ClaudeConfig"')
    expect(wrapper).toContain(
      '"%SIDECAR%" cli --app-root "%APP_ROOT%" %*',
    )
  })

  it('reports unsupported status when the current launcher is not a bundled sidecar', async () => {
    const sourcePath = join(tempSourceDir, 'claude')
    await writeFile(sourcePath, '#!/bin/sh\necho plain-cli\n', 'utf8')
    process.env.CLAUDE_CLI_PATH = sourcePath

    const status = await ensureDesktopCliLauncherInstalled()

    expect(status.supported).toBe(false)
    expect(status.installed).toBe(false)
    expect(status.command).toBe('agentmates')
  })
})
