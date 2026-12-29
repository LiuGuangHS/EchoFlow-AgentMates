import { expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runWithCwdOverride } from './cwd.js'
import { execFileNoThrow, execFileNoThrowWithCwd } from './execFileNoThrow.js'

const bunArgs = ['--no-env-file', '--no-install', '-e']

test('execFileNoThrow keeps the session cwd by default or when requested and passes literal arguments', async () => {
  const directory = mkdtempSync(join(tmpdir(), '项目 目录-'))
  try {
    const args = [
      ...bunArgs,
      'console.log(JSON.stringify([process.cwd(), ...process.argv.slice(1)]))',
      '中文 文件.txt',
      '',
    ]
    await runWithCwdOverride(directory, async () => {
      for (const options of [undefined, { useCwd: true, timeout: 5000 }]) {
        const result = await execFileNoThrow(process.execPath, args, options)
        expect(result.code).toBe(0)
        expect(JSON.parse(result.stdout)).toEqual([
          realpathSync(directory),
          '中文 文件.txt',
          '',
        ])
      }
    })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('execFileNoThrow inherits the process cwd for an options object without useCwd or with useCwd false', async () => {
  await runWithCwdOverride(tmpdir(), async () => {
    for (const options of [{ timeout: 5000 }, { useCwd: false }]) {
      const result = await execFileNoThrow(
        process.execPath,
        [...bunArgs, 'console.log(process.cwd())'],
        options,
      )
      expect(result.stdout).toBe(process.cwd())
    }
  })
})

test('execFileNoThrowWithCwd resolves argument and setup errors even before spawn', async () => {
  const invalidArg = await execFileNoThrowWithCwd(process.execPath, ['bad\0arg'])
  expect(invalidArg).toMatchObject({ code: 1, stdout: '', stderr: '' })
  expect(invalidArg.error).toBeTruthy()
  const invalidTimeout = await execFileNoThrowWithCwd(process.execPath, [], {
    timeout: -1,
    preserveOutputOnError: false,
  })
  expect(invalidTimeout).toEqual({ code: 1, stdout: '', stderr: '' })
})

test('execFileNoThrowWithCwd rejects a blank shell command', async () => {
  const blank = await execFileNoThrowWithCwd('  ', [], { shell: true })
  expect(blank.code).not.toBe(0)
})

test('execFileNoThrowWithCwd rejects non-string arguments before execution', async () => {
  const args = [...bunArgs, 'console.log("started")', 42] as unknown as string[]
  const invalid = await execFileNoThrowWithCwd(process.execPath, args)
  expect(invalid.code).not.toBe(0)
  expect(invalid.stdout).toBe('')
})

test('execFileNoThrowWithCwd preserves stdin, env and an explicit cwd', async () => {
  const result = await execFileNoThrowWithCwd(
    process.execPath,
    [
      ...bunArgs,
      'const input = require("node:fs").readFileSync(0, "utf8"); console.log(JSON.stringify([process.cwd(), process.env.FIXTURE, input]))',
    ],
    { cwd: tmpdir(), env: { FIXTURE: '测试' }, stdin: 'pipe', input: 'a b' },
  )
  expect(result.code).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual([realpathSync(tmpdir()), '测试', 'a b'])
})

test('execFileNoThrowWithCwd preserves the exit code with or without error output', async () => {
  const args = [...bunArgs, 'console.log("out"); console.error("err"); process.exit(7)']
  const result = await execFileNoThrowWithCwd(process.execPath, args)
  expect(result).toMatchObject({ code: 7, stdout: 'out', stderr: 'err' })
  expect(result.error).toContain('7')
  const quiet = await execFileNoThrowWithCwd(process.execPath, args, {
    preserveOutputOnError: false,
  })
  expect(quiet).toEqual({ code: 7, stdout: '', stderr: '' })
})

test('execFileNoThrowWithCwd supports explicit shell commands and a custom shell', async () => {
  const shellPath = process.platform === 'win32' ? process.env.ComSpec ?? 'cmd.exe' : '/bin/sh'
  for (const shell of [true, shellPath]) {
    const result = await execFileNoThrowWithCwd('echo helper output', [], { shell })
    expect(result).toEqual({ code: 0, stdout: 'helper output', stderr: '' })
    const withArgs = await execFileNoThrowWithCwd('echo', ['helper', 'output'], { shell })
    expect(withArgs).toEqual({ code: 0, stdout: 'helper output', stderr: '' })
  }
})

test('execFileNoThrowWithCwd reports cancellation before attempting execution', async () => {
  const result = await execFileNoThrowWithCwd(process.execPath, [], {
    abortSignal: AbortSignal.abort(),
    timeout: -1,
  })
  expect(result.code).not.toBe(0)
  expect(result.error).toMatch(/cancel|abort/i)
})

test('execFileNoThrowWithCwd reports a missing executable and terminates a timed out child', async () => {
  const missing = await execFileNoThrowWithCwd('missing-command-' + crypto.randomUUID(), [])
  expect(missing.code).not.toBe(0)
  expect(missing.error).toBeTruthy()
  const result = await execFileNoThrowWithCwd(
    process.execPath, [...bunArgs, 'setTimeout(() => {}, 30_000)'], { timeout: 100 },
  )
  expect(result.code).not.toBe(0)
  expect(result.error).toMatch(/timed out|timeout/i)
})

test('execFileNoThrowWithCwd cancels a child with the current execa API', async () => {
  const controller = new AbortController()
  const startedAt = Date.now()
  const child = execFileNoThrowWithCwd(
    process.execPath,
    [...bunArgs, 'setTimeout(() => {}, 30_000)'],
    { abortSignal: controller.signal, timeout: 30_000 },
  )
  controller.abort()

  const result = await child
  expect(result.code).not.toBe(0)
  expect(result.error).toMatch(/cancel|abort/i)
  expect(Date.now() - startedAt).toBeLessThan(5_000)
})
