import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { existsSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getSessionId, getSessionProjectDir, regenerateSessionId, switchSession } from '../bootstrap/state.js'
import { runWithCwdOverride } from './cwd.js'
import { exec, type ExecOptions, getShellConfig } from './Shell.js'
import { createBashShellProvider } from './shell/bashProvider.js'
import * as guard from './shell/parentProcessGuard.js'
import { ANDROID_SYSTEM_SHELL } from './shell/shellProvider.js'
import { _resetTaskOutputDirForTest, getTaskOutputDir } from './task/diskOutput.js'
import { TaskOutput } from './task/TaskOutput.js'

const originalConfig = process.env.CLAUDE_CONFIG_DIR
const originalCache = getShellConfig.cache
let directory: string

beforeEach(async () => {
  directory = await fs.mkdtemp(join(tmpdir(), 'shell-cancel-'))
  process.env.CLAUDE_CONFIG_DIR = join(directory, 'config')
  _resetTaskOutputDirForTest()
  const provider = await createBashShellProvider(ANDROID_SYSTEM_SHELL)
  getShellConfig.cache = new Map([[undefined, Promise.resolve({ provider })]])
})

afterEach(async () => {
  getShellConfig.cache = originalCache
  _resetTaskOutputDirForTest()
  if (originalConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfig
  await fs.rm(directory, { recursive: true, force: true })
})

async function expectCancelled(signal: AbortSignal, options: ExecOptions) {
  using spawn = spyOn(guard, 'spawnWithParentProcessGuard')
  const command = await runWithCwdOverride(directory, () =>
    exec('printf ran > marker', signal, 'bash', { ...options, preventCwdChanges: true }),
  )
  try {
    const result = await command.result
    expect(signal.aborted).toBe(true)
    expect(spawn).not.toHaveBeenCalled()
    expect(existsSync(join(directory, 'marker'))).toBe(false)
    expect(command.status).toBe('killed')
    expect(result).toMatchObject({ code: 145, interrupted: true, stdout: '' })
  } finally {
    command.cleanup()
  }
}

test('pipe mode honors cancellation during environment preparation', async () => {
  const controller = new AbortController()
  const { provider } = await getShellConfig()
  const getOverrides = provider.getEnvironmentOverrides.bind(provider)
  using overrides = spyOn(provider, 'getEnvironmentOverrides').mockImplementation(
    async command => {
      const env = await getOverrides(command)
      controller.abort()
      return env
    },
  )
  await expectCancelled(controller.signal, { onStdout: () => {} })
  expect(existsSync(getTaskOutputDir())).toBe(false)
})

test('cancelling during task directory creation skips opening the output file', async () => {
  const controller = new AbortController()
  const mkdir = fs.mkdir
  const taskDir = getTaskOutputDir()
  using created = spyOn(fs, 'mkdir').mockImplementation(
    async (...args: Parameters<typeof fs.mkdir>) => {
      await mkdir(...args)
      if (args[0] === taskDir) controller.abort()
      return undefined
    },
  )
  using opened = spyOn(fs, 'open')
  await expectCancelled(controller.signal, {})
  expect(opened.mock.calls.some(([path]) => String(path).endsWith('.output'))).toBe(false)
})

test('a failed output directory releases the unstarted progress tracker', async () => {
  const controller = new AbortController()
  const mkdir = fs.mkdir
  const taskDir = getTaskOutputDir()
  const failure = new Error('fixture directory unavailable')
  using created = spyOn(fs, 'mkdir').mockImplementation(
    async (...args: Parameters<typeof fs.mkdir>) => {
      if (args[0] === taskDir) throw failure
      await mkdir(...args)
      return undefined
    },
  )
  using clear = spyOn(TaskOutput.prototype, 'clear')
  using spawn = spyOn(guard, 'spawnWithParentProcessGuard')
  await expect(runWithCwdOverride(directory, () =>
    exec('printf unused', controller.signal, 'bash', { onProgress: () => {} }),
  )).rejects.toBe(failure)
  expect(spawn).not.toHaveBeenCalled()
  expect(clear).toHaveBeenCalledTimes(1)
})

test('cancellation during output open closes the file and releases progress tracking', async () => {
  const controller = new AbortController()
  const open = fs.open
  let output: fs.FileHandle | undefined
  using opened = spyOn(fs, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args)
    if (String(args[0]).endsWith('.output')) {
      output = handle
      controller.abort()
    }
    return handle
  })
  using clear = spyOn(TaskOutput.prototype, 'clear')
  await expectCancelled(controller.signal, { onProgress: () => {} })
  expect(output?.fd).toBe(-1)
  expect(await fs.readdir(getTaskOutputDir())).toEqual([])
  expect(clear).toHaveBeenCalledTimes(1)
})

test('a session switch during mkdir keeps output open and cancellation on the original file', async () => {
  const session = getSessionId()
  const project = getSessionProjectDir()
  const controller = new AbortController()
  const taskDir = getTaskOutputDir()
  const { mkdir, open } = fs
  using created = spyOn(fs, 'mkdir').mockImplementation(
    async (...args: Parameters<typeof fs.mkdir>) => {
      await mkdir(...args)
      if (args[0] === taskDir) regenerateSessionId()
      return undefined
    },
  )
  using opened = spyOn(fs, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args)
    if (String(args[0]).endsWith('.output')) controller.abort()
    return handle
  })
  try {
    await expectCancelled(controller.signal, {})
    expect(getTaskOutputDir()).not.toBe(taskDir)
    expect(await fs.readdir(taskDir)).toEqual([])
    expect(existsSync(getTaskOutputDir())).toBe(false)
  } finally {
    switchSession(session, project)
  }
})

test('a pre-existing output file is never claimed for cancellation cleanup', async () => {
  const controller = new AbortController()
  const open = fs.open
  let existing = ''
  using opened = spyOn(fs, 'open').mockImplementation(async (...args) => {
    if (String(args[0]).endsWith('.output')) {
      existing = String(args[0])
      await fs.writeFile(existing, 'preserve', { flag: 'wx' })
      controller.abort()
    }
    return open(...args)
  })
  using clear = spyOn(TaskOutput.prototype, 'clear')
  await expect(
    runWithCwdOverride(directory, () =>
      exec('printf ran > marker', controller.signal, 'bash', { onProgress: () => {} }),
    ),
  ).rejects.toMatchObject({ code: 'EEXIST' })
  expect(await fs.readFile(existing, 'utf8')).toBe('preserve')
  expect(clear).toHaveBeenCalledTimes(1)
})
