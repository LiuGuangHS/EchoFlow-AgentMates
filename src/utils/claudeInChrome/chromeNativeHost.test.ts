import { expect, spyOn, test } from 'bun:test'
import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import {
  createSandboxedTestEnvironment,
  createServerTestSandbox,
  removeTestSandbox,
} from '../../../scripts/pr/test-environment.js'
import { runChromeNativeHost } from './chromeNativeHost.js'
import * as sockets from './common.js'

test.skipIf(process.platform === 'win32')('Chrome host starts with private diagnostics in the selected profile', async () => {
  const home = await createServerTestSandbox(['/tmp', '/var/tmp'])
  const root = join(home, 'selected')
  const previous = join(home, '.claude', 'debug')
  const name = 'chrome-native-host.txt'
  const debug = join(root, 'debug')
  const env = createSandboxedTestEnvironment(home, { CLAUDE_CONFIG_DIR: root, USER_TYPE: 'ant' })
  const original = Object.entries(env).map(([key]) => [key, process.env[key]] as const)
  const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')!
  const socketDir = join(home, 'sockets')
  using dir = spyOn(sockets, 'getSocketDir').mockReturnValue(socketDir)
  using path = spyOn(sockets, 'getSecureSocketPath').mockReturnValue(join(socketDir, 'host.sock'))
  using log = spyOn(console, 'error').mockImplementation(() => {})
  const start = async () => {
    const input = new PassThrough()
    Object.defineProperty(process, 'stdin', { configurable: true, value: input })
    input.end()
    await runChromeNativeHost()
    expect(log).toHaveBeenCalledWith('[Claude Chrome Native Host] Initializing...')
    log.mockClear()
  }
  try {
    Object.assign(process.env, env)
    await mkdir(previous, { recursive: true })
    await writeFile(join(previous, name), 'previous diagnostics')
    await start()
    const file = Bun.file(join(debug, name))
    const deadline = Date.now() + 2000
    while (Date.now() < deadline && !(await file.text().catch(() => '')).includes('Initializing...')) {
      await Bun.sleep(10)
    }
    expect(await file.text()).toContain('Initializing...')
    expect((await stat(debug)).mode & 0o777).toBe(0o700)
    expect((await stat(join(debug, name))).mode & 0o777).toBe(0o600)
    const other = join(home, 'other')
    process.env.CLAUDE_CONFIG_DIR = other
    await mkdir(other)
    await symlink(previous, join(other, 'debug'))
    await start()
    expect(await readFile(join(previous, name), 'utf8')).toBe('previous diagnostics')
  } finally {
    Object.defineProperty(process, 'stdin', stdin)
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    removeTestSandbox(home, 'chrome-native-host')
  }
})
