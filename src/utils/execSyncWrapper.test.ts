import { expect, expectTypeOf, test } from 'bun:test'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { execSync_DEPRECATED } from './execSyncWrapper.js'

test('execSync_DEPRECATED runs argv directly and keeps encoding, cwd and empty arguments', () => {
  const args = [
    '--no-env-file',
    '--no-install',
    '-e',
    'console.log(JSON.stringify([process.cwd(), ...process.argv.slice(1)]))',
    '文件 名.txt',
    '',
  ] as const
  const output = execSync_DEPRECATED(process.execPath, args, { cwd: tmpdir(), encoding: 'utf-8' })
  expect(JSON.parse(output)).toEqual([realpathSync(tmpdir()), '文件 名.txt', ''])
  expect(output.endsWith('\n')).toBe(true)
  expect(Buffer.isBuffer(execSync_DEPRECATED(process.execPath, args))).toBe(true)
})

test('execSync_DEPRECATED returns null when stdout is inherited or ignored', () => {
  const args = ['--no-env-file', '--no-install', '-e', 'process.exit(0)']
  const inherited = execSync_DEPRECATED(process.execPath, args, { stdio: 'inherit' })
  const ignored = execSync_DEPRECATED(process.execPath, args, {
    stdio: ['ignore', 'ignore', 'ignore'],
    encoding: 'utf8',
  })
  expectTypeOf(inherited).toEqualTypeOf<null>()
  expectTypeOf(ignored).toEqualTypeOf<null>()
  expect(inherited).toBeNull()
  expect(ignored).toBeNull()
})

test('execSync_DEPRECATED rejects malformed executable and argument boundaries', () => {
  expect(() => execSync_DEPRECATED('  \t ', [])).toThrow(TypeError)
  expect(() => execSync_DEPRECATED('echo\0', [])).toThrow(TypeError)
  expect(() => execSync_DEPRECATED(process.execPath, ['bad\0arg'])).toThrow(TypeError)
})

test('execSync_DEPRECATED propagates the exit status to editor callers', () => {
  let failure: unknown
  try {
    execSync_DEPRECATED(
      process.execPath,
      ['--no-env-file', '--no-install', '-e', 'process.exit(7)'],
      { stdio: 'ignore' },
    )
  } catch (error) {
    failure = error
  }
  expect(failure).toMatchObject({ status: 7 })
})

test('execSync_DEPRECATED preserves success and cancellation for Windows editors without an extension', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const editor = process.execPath.replace(/\.exe$/i, '')
  const runEditor = (exitCode: number) => execSync_DEPRECATED(
    editor,
    ['--no-env-file', '--no-install', '-e', `process.exit(${exitCode})`],
    { stdio: 'inherit' },
  )
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    expect(runEditor(0)).toBeNull()
    expect(() => runEditor(9)).toThrow(expect.objectContaining({ status: 9, exitCode: 9 }))
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})
