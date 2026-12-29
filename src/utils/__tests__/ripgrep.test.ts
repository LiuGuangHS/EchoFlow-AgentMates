import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import * as childProcess from 'node:child_process'
import * as fs from 'node:fs'
import { rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import * as bundled from '../bundledMode.js'
import {
  RIPGREP_PATH_ENV,
  getBundledRipgrepPath,
  getRipgrepStatus,
  isUsableBuiltinRipgrepPath,
  resetRipgrepStateForTests,
  ripGrep,
  ripgrepCommand,
} from '../ripgrep.js'

const tempFiles: string[] = []
const originalExplicitPath = process.env[RIPGREP_PATH_ENV]

afterEach(async () => {
  await Promise.all(tempFiles.splice(0).map(path => rm(path, { force: true })))
  if (originalExplicitPath === undefined) {
    delete process.env[RIPGREP_PATH_ENV]
  } else {
    process.env[RIPGREP_PATH_ENV] = originalExplicitPath
  }
  resetRipgrepStateForTests()
})

describe('isUsableBuiltinRipgrepPath', () => {
  test('rejects Bun virtual filesystem paths', () => {
    expect(
      isUsableBuiltinRipgrepPath('B:\\~BUN\\root\\vendor\\ripgrep\\x64-win32\\rg.exe'),
    ).toBe(false)
    expect(
      isUsableBuiltinRipgrepPath('/$bunfs/root/vendor/ripgrep/arm64-darwin/rg'),
    ).toBe(false)
  })

  test('rejects missing paths', () => {
    expect(
      isUsableBuiltinRipgrepPath(join(tmpdir(), 'missing-cc-haha-rg')),
    ).toBe(false)
  })

  test('accepts real filesystem paths', async () => {
    const filePath = join(tmpdir(), `agentmates-rg-${Date.now()}`)
    await writeFile(filePath, '')
    tempFiles.push(filePath)

    expect(isUsableBuiltinRipgrepPath(filePath)).toBe(true)
  })
})

test.skipIf(process.platform === 'win32')('ripgrep distinguishes no matches, partial output and a missing binary', async () => {
  const file = join(tmpdir(), `agentmates-rg-${crypto.randomUUID()}`)
  await writeFile(file, [
    '#!/bin/sh',
    'case "$2" in',
    '  --version) echo "ripgrep fixture" ;;',
    '  none) exit 1 ;;',
    '  partial) echo retained; exit 2 ;;',
    'esac',
  ].join('\n'), { mode: 0o755 })
  tempFiles.push(file)
  process.env[RIPGREP_PATH_ENV] = file
  resetRipgrepStateForTests()
  const signal = new AbortController().signal
  expect(getRipgrepStatus().path).toBe(file)
  expect(await ripGrep(['none'], file, signal)).toEqual([])
  expect(await ripGrep(['partial'], file, signal)).toEqual(['retained'])
  await rm(file)
  await expect(ripGrep(['none'], file, signal)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('embedded ripgrep retains output on exit and reports a spawn error without cmd', async () => {
  resetRipgrepStateForTests()
  {
    using packaged = spyOn(bundled, 'isInBundledMode').mockReturnValue(true)
    using noSidecar = spyOn(fs, 'existsSync').mockReturnValue(false)
    expect(getRipgrepStatus().mode).toBe('embedded')
  }

  // Match the piped spawn overload used by embedded rg. Start each child only
  // when requested so the error listener is attached before ENOENT fires.
  const pipes: {
    spawn(
      command: string,
      args: readonly string[],
      options: childProcess.SpawnOptionsWithoutStdio,
    ): childProcess.ChildProcessWithoutNullStreams
  } = childProcess
  const spawn = childProcess.spawn
  const missing = join(tmpdir(), `missing-rg-${crypto.randomUUID()}`)
  using children = spyOn(pipes, 'spawn')
    .mockImplementationOnce(() => spawn(process.execPath, [
      '--no-env-file', '--no-install', '-e', 'console.log("retained"); process.exitCode = 2',
    ]))
    .mockImplementationOnce(() => spawn(missing))
  const signal = new AbortController().signal
  expect(await ripGrep(['partial'], missing, signal)).toEqual(['retained'])
  await expect(ripGrep(['none'], missing, signal)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(children).toHaveBeenCalledTimes(2)
})

describe('packaged ripgrep resolution', () => {
  test.each([
    ['libagentmates-sidecar.so', false],
    ['agentmates-sidecar-linux', false],
    ['bun-internal', true],
  ] as const)(
    'checks for native ripgrep dispatch in %s when the bundle includes WebAssembly',
    (executable, native) => {
      const originalExec = process.execPath
      const embedded = Bun.embeddedFiles
      try {
        process.execPath = join(tmpdir(), 'missing-sidecar-sibling', executable)
        Object.assign(Bun, { embeddedFiles: [new Blob(['packaged fixture'])] })
        delete process.env[RIPGREP_PATH_ENV]
        resetRipgrepStateForTests()
        const command = ripgrepCommand()
        expect(command.rgPath === process.execPath).toBe(native)
        expect(command.argv0).toBe(native ? 'rg' : undefined)
      } finally {
        process.execPath = originalExec
        Object.assign(Bun, { embeddedFiles: embedded })
      }
    },
  )

  test('maps every desktop runtime to the sidecar sibling binary', () => {
    expect(getBundledRipgrepPath({
      platform: 'darwin',
      arch: 'arm64',
      execPath: '/app/agentmates-sidecar-aarch64-apple-darwin',
    })).toBe('/app/rg')
    expect(getBundledRipgrepPath({
      platform: 'darwin',
      arch: 'x64',
      execPath: '/app/agentmates-sidecar-x86_64-apple-darwin',
    })).toBe('/app/rg')
    expect(getBundledRipgrepPath({
      platform: 'win32',
      arch: 'x64',
      execPath: 'C:\\app\\agentmates-sidecar-x86_64-pc-windows-msvc.exe',
    })).toBe('C:\\app\\rg.exe')
    expect(getBundledRipgrepPath({
      platform: 'win32',
      arch: 'arm64',
      execPath: 'C:\\app\\agentmates-sidecar-aarch64-pc-windows-msvc.exe',
    })).toBe('C:\\app\\rg.exe')
    expect(getBundledRipgrepPath({
      platform: 'linux',
      arch: 'x64',
      execPath: '/app/agentmates-sidecar-x86_64-unknown-linux-gnu',
    })).toBe('/app/rg')
    expect(getBundledRipgrepPath({
      platform: 'linux',
      arch: 'arm64',
      execPath: '/app/agentmates-sidecar-aarch64-unknown-linux-gnu',
    })).toBe('/app/rg')
  })

  test('prefers an explicit packaged executable over PATH lookup', async () => {
    const filePath = join(tmpdir(), `agentmates-explicit-rg-${Date.now()}`)
    await writeFile(filePath, '')
    tempFiles.push(filePath)
    process.env[RIPGREP_PATH_ENV] = filePath
    resetRipgrepStateForTests()

    expect(getRipgrepStatus()).toMatchObject({
      mode: 'builtin',
      path: filePath,
    })
    expect(ripgrepCommand()).toMatchObject({
      rgPath: filePath,
      rgArgs: ['--no-config'],
    })
  })
})
