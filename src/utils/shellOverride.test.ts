import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import * as childProcess from 'node:child_process'
import * as fs from 'node:fs'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findSuitableShell } from './Shell.js'
import { PRODUCT_NAME } from './productIdentity.generated.js'

const originalOverride = process.env.CLAUDE_CODE_SHELL
let dir: string | null = null

afterEach(() => {
  if (originalOverride === undefined) delete process.env.CLAUDE_CODE_SHELL
  else process.env.CLAUDE_CODE_SHELL = originalOverride
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = null
})

describe.skipIf(process.platform === 'win32')('CLAUDE_CODE_SHELL override', () => {
  test('only the bundled phone instance selects the Android system shell', async () => {
    const originalPath = process.execPath
    const embedded = Bun.embeddedFiles
    const instance = process.env.ECHOFLOW_MOBILE_INSTANCE
    const accessSync = fs.accessSync
    const access = spyOn(fs, 'accessSync').mockImplementation((path, mode) => {
      if (path !== '/system/bin/sh') accessSync(path, mode)
    })
    try {
      delete process.env.CLAUDE_CODE_SHELL
      process.env.ECHOFLOW_MOBILE_INSTANCE = crypto.randomUUID()
      expect(await findSuitableShell()).not.toBe('/system/bin/sh')
      process.execPath = join(import.meta.dir, 'libagentmates-sidecar.so')
      Object.assign(Bun, { embeddedFiles: [new Blob(['compiled fixture'])] })
      expect(await findSuitableShell()).toBe('/system/bin/sh')
    } finally {
      access.mockRestore()
      process.execPath = originalPath
      Object.assign(Bun, { embeddedFiles: embedded })
      if (instance === undefined) delete process.env.ECHOFLOW_MOBILE_INSTANCE
      else process.env.ECHOFLOW_MOBILE_INSTANCE = instance
    }
  })

  test('reports the product name when no shell can be executed', async () => {
    const unavailable = () => { throw new Error('shell unavailable') }
    const access = spyOn(fs, 'accessSync').mockImplementation(unavailable)
    const execute = spyOn(childProcess, 'execFileSync').mockImplementation(unavailable)
    try {
      await expect(findSuitableShell()).rejects.toThrow(`The ${PRODUCT_NAME} CLI requires a POSIX shell`)
    } finally {
      execute.mockRestore()
      access.mockRestore()
    }
  })

  test('falls back to detection when the override cannot run', async () => {
    dir = mkdtempSync(join(tmpdir(), 'agentmates-shell-override-'))
    const brokenBash = join(dir, 'bash')
    // Not executable, so the X_OK check fails and the --version probe runs.
    writeFileSync(brokenBash, '#!/bin/sh\nexit 0\n', { mode: 0o644 })
    process.env.CLAUDE_CODE_SHELL = brokenBash

    const shell = await findSuitableShell()

    expect(shell).not.toBe(brokenBash)
    expect(shell).toMatch(/(bash|zsh)$/)
  })
})
