import { expect, spyOn, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as bundled from '../bundledMode.js'
import { handleUrlSchemeLaunch } from './protocolHandler.js'
import { MACOS_BUNDLE_ID } from './registerProtocol.js'
import * as launcher from './terminalLauncher.js'

const valid = 'timeout => timeout === 5000 ? "claude-cli://open?q=hello+world&cwd=/example" : null'

test.each([
  ['a named export', `exports.waitForUrlEvent = ${valid}`, 0],
  ['a default export', `exports.default = { waitForUrlEvent: ${valid} }`, 0],
  ['a rejected URI', 'exports.waitForUrlEvent = () => "other://open"', 1],
  ['a non-string event', 'exports.waitForUrlEvent = () => ({ url: "claude-cli://open" })', null],
  ['a timeout', 'exports.waitForUrlEvent = () => ""', null],
  ['an incompatible API', 'exports.waitForUrlEvent = 1', null],
  ['a missing binary', 'throw new Error("unavailable")', null],
  ['a missing package', undefined, null],
] as const)('URL launch from the installed app with %s', async (_, plugin, expected) => {
  const directory = await mkdtemp(join(tmpdir(), 'protocol-handler-'))
  const identifier = process.env.__CFBundleIdentifier
  const executable = process.execPath
  const cwd = process.cwd()
  using mode = spyOn(bundled, 'isBundledWorkerHost').mockReturnValue(true)
  using launch = spyOn(launcher, 'launchInTerminal').mockResolvedValue(true)
  using errors = spyOn(console, 'error').mockImplementation(() => {})
  try {
    const project = join(directory, 'project')
    const installed = join(directory, 'app')
    const filename = 'node_modules/url-handler-napi/index.js'
    await mkdir(dirname(join(project, filename)), { recursive: true })
    await writeFile(join(project, filename), "require('fs').writeFileSync('wrong-module', 'project')")
    await mkdir(join(installed, 'bin'), { recursive: true })
    if (plugin !== undefined) {
      await mkdir(dirname(join(installed, filename)), { recursive: true })
      await writeFile(join(installed, filename), "require('fs').writeFileSync('loaded', 'app')\n" + plugin)
    }
    process.chdir(project)
    process.execPath = join(installed, 'bin', 'cli')
    process.env.__CFBundleIdentifier = 'unrelated'
    expect(await handleUrlSchemeLaunch()).toBeNull()
    expect(existsSync('loaded')).toBe(false)
    process.env.__CFBundleIdentifier = MACOS_BUNDLE_ID
    expect(await handleUrlSchemeLaunch()).toBe(expected)
    expect(existsSync('wrong-module')).toBe(false)
    expect(existsSync('loaded')).toBe(plugin !== undefined)
    expect(launch).toHaveBeenCalledTimes(expected === 0 ? 1 : 0)
    if (expected === 0) {
      expect(launch).toHaveBeenCalledWith(process.execPath, expect.objectContaining({ cwd: '/example', query: 'hello world' }))
    }
    expect(errors).toHaveBeenCalledTimes(expected === 1 ? 1 : 0)
  } finally {
    process.chdir(cwd)
    process.execPath = executable
    if (identifier === undefined) delete process.env.__CFBundleIdentifier
    else process.env.__CFBundleIdentifier = identifier
    await rm(directory, { recursive: true, force: true })
  }
})
