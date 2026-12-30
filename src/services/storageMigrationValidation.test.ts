import { afterEach, expect, test } from 'bun:test'
import { execFileSync, type spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStorageMigrationHooks, hasIndependentWindowsInstall, independentWindowsInstallProbe, lockWindowsSnapshot, validateStorageSQLite } from './storageMigrationValidation.js'

const directories: string[] = []
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

async function fixtureDirectory() {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'migration-validation-')))
  directories.push(directory)
  return directory
}

const binding = (root: string) => ({ root, internalDir: join(root, 'echoflow-code'), selection: 'explicit' as const })

test('validates an intact database through a private copy', async () => {
  const directory = await fixtureDirectory()
  const database = join(directory, 'state.sqlite')
  const db = new DatabaseSync(database)
  db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1)')
  db.close()
  const hooks = createStorageMigrationHooks(binding(directory))
  let copy = ''
  await hooks.validateSQLite!(database, path => { copy = path })
  expect(copy).not.toBe(database)
  expect(copy.endsWith('state.sqlite')).toBe(true)
})

test('rejects a file that is not a database', async () => {
  const directory = await fixtureDirectory()
  const database = join(directory, 'broken.sqlite')
  await writeFile(database, 'this is not sqlite '.repeat(200))
  await expect(validateStorageSQLite(database)).rejects.toThrow()
})

test('hooks expose the Windows permission operations and add credential hooks only on macOS', () => {
  const root = join(tmpdir(), 'migration-validation-hooks')
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  try {
    Object.defineProperty(process, 'platform', { value: 'linux' })
    const linux = createStorageMigrationHooks(binding(root))
    expect(linux.hasIndependentWindowsInstall).toBeUndefined()
    expect(linux.lockWindowsSnapshot).toBeUndefined()
    expect(typeof linux.permissions?.restrictStaging).toBe('function')
    expect(typeof linux.permissions?.preflight).toBe('function')
    expect(typeof linux.permissions?.preserve).toBe('function')
    expect(linux.prepareResources).toBeUndefined()

    Object.defineProperty(process, 'platform', { value: 'win32' })
    expect(typeof createStorageMigrationHooks(binding(root)).hasIndependentWindowsInstall).toBe('function')
    expect(createStorageMigrationHooks(binding(root)).lockWindowsSnapshot).toBe(lockWindowsSnapshot)

    Object.defineProperty(process, 'platform', { value: 'darwin' })
    const darwin = createStorageMigrationHooks(binding(root))
    expect(typeof darwin.prepareResources).toBe('function')
    expect(typeof darwin.validateResources).toBe('function')
    expect(typeof darwin.cleanupResources).toBe('function')
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

function snapshotFixture() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const child = Object.assign(new EventEmitter(), { stdin, stdout, exitCode: null, killed: false, kill: () => child.emit('close', 1) })
  const controller = new AbortController()
  const file = join(tmpdir(), 'selected file 中文.jsonl')
  let request = ''
  stdin.on('data', chunk => { request += chunk.toString() })
  stdin.on('finish', () => child.emit('close', 0))
  const start = ((executable: string, args: string[]) => {
    expect(executable).toMatch(/WindowsPowerShell\\v1\.0\\powershell\.exe$/i)
    expect(Buffer.from(args.at(-1)!, 'base64').toString('utf16le')).not.toContain(file)
    return child
  }) as unknown as typeof spawn
  const operation = lockWindowsSnapshot([file], controller.signal, start)
  return { child, controller, operation, file, request: () => request }
}

test('a Windows source lock stays live through publication and releases on stdin close', async () => {
  const { operation, child, request, file } = snapshotFixture()
  child.stdout.write('rea')
  child.stdout.write('dy\r\n')
  const lease = await operation
  expect(JSON.parse(request())).toEqual([file])
  await lease.check()
  expect(child.stdin.writableEnded).toBe(false)
  await lease.release()
  expect(child.stdin.writableEnded).toBe(true)
  await expect(lease.check()).rejects.toThrow(/snapshot/i)
})

test.each(['ready', 'lost'])('Windows snapshot waits for the destination handles in the original reader (%s)', async phase => {
  const { operation, child, request, file } = snapshotFixture()
  child.stdout.write('ready\n')
  const lease = await operation
  const target = join(tmpdir(), 'published.json')
  try {
    const pending = lease.check([target])
    if (phase === 'lost') {
      child.emit('close', 1)
      await expect(pending).rejects.toThrow(/snapshot/i)
    } else {
      child.stdout.write('ready\r\n')
      await pending
      lease.assertHeld()
    }
    expect(request().trim().split('\n').map(line => JSON.parse(line))).toEqual([[file], [target]])
  } finally { await lease.release() }
})

test.each(['refused', 'garbage', 'aborted', 'lost'])('Windows snapshot %s cannot authorize publication', async reason => {
  const { operation, child, controller } = snapshotFixture()
  if (reason === 'lost') {
    child.stdout.write('ready\n')
    const lease = await operation
    child.emit('close', 1)
    expect(() => lease.assertHeld()).toThrow(/snapshot/i)
    await expect(lease.check()).rejects.toThrow(/snapshot/i)
    await lease.release()
    return
  }
  if (reason === 'refused') child.emit('close', 1)
  if (reason === 'garbage') child.stdout.write('unknown\n')
  if (reason === 'aborted') controller.abort(new Error('cancelled snapshot'))
  await expect(operation).rejects.toThrow(/snapshot/i)
})

test.skipIf(process.platform !== 'win32')('Windows snapshot holds only the selected originals until release', async () => {
  const directory = await fixtureDirectory()
  const file = join(directory, '会话 original.jsonl')
  const unrelated = join(directory, 'unrelated.jsonl')
  const target = join(directory, 'published.jsonl')
  await writeFile(file, 'original')
  const lease = await lockWindowsSnapshot([file], new AbortController().signal)
  try {
    await lease.check()
    await writeFile(target, 'published')
    await lease.check([target])
    await expect(writeFile(target, 'changed')).rejects.toThrow()
    await expect(writeFile(file, 'changed')).rejects.toThrow()
    await writeFile(unrelated, 'unrelated')
    expect(await readFile(file, 'utf8')).toBe('original')
  } finally { await lease.release() }
  await writeFile(file, 'after')
  await writeFile(target, 'after')
  expect(await readFile(file, 'utf8')).toBe('after')
}, 20_000)

test('Windows migration needs an explicit installation result before selecting shared data', async () => {
  const probe = (stdout: string) => hasIndependentWindowsInstall(async (file, args) => {
    expect(file).toMatch(/WindowsPowerShell\\v1\.0\\powershell\.exe$/i)
    expect(Buffer.from(args.at(-1)!, 'base64').toString('utf16le')).toBe(independentWindowsInstallProbe)
    return { stdout }
  })
  expect(await probe('installed\r\n')).toBe(true)
  expect(await probe('absent\r\n')).toBe(false)
  await expect(probe('')).rejects.toThrow('Cannot verify Windows installation ownership')
  await expect(hasIndependentWindowsInstall(async () => { throw new Error('timeout') }))
    .rejects.toThrow('Cannot verify Windows installation ownership')
})

test.skipIf(!Bun.which('powershell.exe'))('only live independent uninstall registrations protect shared storage', () => {
  const probe = independentWindowsInstallProbe
    .replace('[Microsoft.Win32.RegistryKey]::OpenBaseKey', '[Fixture]::OpenBaseKey')
    .replace('[IO.File]::Exists', '[Fixture]::Exists')
  expect(probe).not.toMatch(/RegistryKey\]|IO\.File\]/)
  const script = String.raw`
class Fixture {
  static [string] $registration
  static [string] $command
  [string] $prefix
  static [Fixture] OpenBaseKey([Microsoft.Win32.RegistryHive] $hive, [Microsoft.Win32.RegistryView] $view) {
    $base = [Fixture]::new()
    $base.prefix = "$hive/$view/"
    return $base
  }
  [Fixture] OpenSubKey([string] $key, [bool] $write) {
    if (!$write -and ($this.prefix + $key) -eq [Fixture]::registration) { return $this }
    return $null
  }
  [string] GetValue([string] $name, [object] $fallback, [Microsoft.Win32.RegistryValueOptions] $options) {
    if ($name -eq 'UninstallString') { return [Fixture]::command }
    return $null
  }
  static [bool] Exists([string] $file) { return $file -eq 'C:\测试 目录\Remove.exe' }
  [void] Dispose() {}
}
function Probe { ${probe} }
$ErrorActionPreference = 'Stop'
$key = 'Software\Microsoft\Windows\CurrentVersion\Uninstall'
[Fixture]::command = '"C:\测试 目录\Remove.exe" /currentuser'
[Fixture]::registration = "CurrentUser/Registry64/$key\1308356a-d03c-56d4-a55d-66e6b0745a30"
if ((Probe) -ne 'installed') { throw 'missing current user install' }
[Fixture]::registration = "LocalMachine/Registry32/$key\f01cf2f0-8fe7-55b9-af4b-027bcf9c2cfe"
if ((Probe) -ne 'installed') { throw 'missing machine install' }
[Fixture]::command = '"C:\missing.exe" /allusers'
if ((Probe) -ne 'absent') { throw 'stale registration' }
[Fixture]::command = 'C:\测试 目录\Remove.exe /allusers'
if ((Probe) -ne 'absent') { throw 'malformed uninstaller command' }
[Fixture]::command = '"C:\测试 目录\Remove.exe" /allusers'
[Fixture]::registration = "LocalMachine/Registry32/$key\07d0e591-9bc6-566f-a3d9-c3e3d8d98e53"
if ((Probe) -ne 'absent') { throw 'direct predecessor' }
`
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    windowsHide: true, timeout: 10_000,
  })
}, 15_000)
