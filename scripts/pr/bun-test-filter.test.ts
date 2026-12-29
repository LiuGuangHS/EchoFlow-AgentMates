import { describe, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rootBunTestFilter } from './bun-test-filter'
import { createSandboxedTestEnvironment } from './test-environment'
import { checks, runCheck } from '../quality-gate/persistence-upgrade'

describe('rootBunTestFilter', () => {
  test('roots repository-relative files and directories', () => {
    expect(rootBunTestFilter('src/server/example.test.ts')).toBe(
      './src/server/example.test.ts',
    )
    expect(rootBunTestFilter('electron')).toBe('./electron')
  })

  test('preserves already rooted and absolute filters', () => {
    expect(rootBunTestFilter('./src/example.test.ts')).toBe(
      './src/example.test.ts',
    )
    expect(rootBunTestFilter('../shared/example.test.ts')).toBe(
      '../shared/example.test.ts',
    )
    expect(rootBunTestFilter('/tmp/example.test.ts')).toBe(
      '/tmp/example.test.ts',
    )
    expect(rootBunTestFilter('C:\\repo\\example.test.ts')).toBe(
      'C:\\repo\\example.test.ts',
    )
  })
})

test.each(['filtered', 'skipped'])('a passing neighbor cannot cover a %s persistence suite', async reason => {
  const root = mkdtempSync(join(tmpdir(), 'persistence-runner-'))
  try {
    const passing = "import { test } from 'bun:test'\ntest('migration', () => {})"
    writeFileSync(join(root, 'first.test.ts'), passing)
    writeFileSync(join(root, 'second.test.ts'), reason === 'filtered'
      ? passing.replace('migration', 'unrelated')
      : passing.replace('test(', 'test.skip('))
    const check = {
      title: 'fixture',
      command: ['bun', 'test', './first.test.ts', './second.test.ts', '--test-name-pattern', 'migration'],
    }
    await expect(runCheck(check, root)).rejects.toThrow('second.test.ts')
    writeFileSync(join(root, 'second.test.ts'), passing)
    expect(await runCheck(check, root)).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the native storage opt-in reaches the GUI process and rejects a skipped report', async () => {
  const file = 'electron/storageValidation.test.ts'
  const native = checks.find(item => item.command.includes(file))!
  expect(native.command.filter(arg => arg.endsWith('.test.ts'))).toEqual([file])
  const root = mkdtempSync(join(tmpdir(), 'native-gate-'))
  const dir = join(root, 'desktop')
  const previous = process.env.ECHOFLOW_RUN_NATIVE_STORAGE_VALIDATION
  try {
    mkdirSync(dir)
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'bun report.ts' } }))
    writeFileSync(join(dir, 'report.ts'), `
      const report = process.argv.find(value => value.startsWith('--outputFile.junit=')).split('=')[1]
      if (process.env.ECHOFLOW_RUN_NATIVE_STORAGE_VALIDATION !== '1') process.exit(2)
      const result = await Bun.file('status').text()
      await Bun.write(report, '<testsuites tests="1"><testsuite name="${file}" tests="1"><testcase name="profile">' + result + '</testcase></testsuite></testsuites>')
    `)
    delete process.env.ECHOFLOW_RUN_NATIVE_STORAGE_VALIDATION
    expect(await runCheck(native, root)).toBe(0)
    process.env.ECHOFLOW_RUN_NATIVE_STORAGE_VALIDATION = '1'
    writeFileSync(join(dir, 'status'), '<skipped/>')
    await expect(runCheck(native, root)).rejects.toThrow(file)
    writeFileSync(join(dir, 'status'), '')
    expect(await runCheck(native, root)).toBe(0)
  } finally {
    if (previous === undefined) delete process.env.ECHOFLOW_RUN_NATIVE_STORAGE_VALIDATION
    else process.env.ECHOFLOW_RUN_NATIVE_STORAGE_VALIDATION = previous
    rmSync(root, { recursive: true, force: true })
  }
})

test('the persistence gate runs both future-version preference write guards', async () => {
  const root = mkdtempSync(join(tmpdir(), 'preference-gate-'))
  const check = checks.find(item => item.title === 'Desktop UI preference migrations')!
  const file = 'src/server/__tests__/desktop-ui-preferences.test.ts'
  const cases = [
    'rejects invalid pin requests, extra paths and writes to future preferences without changing the file',
    'refuses every desktop preference write for a future schema',
  ]
  try {
    mkdirSync(join(root, 'src/server/__tests__'), { recursive: true })
    for (const skip of [...cases, null]) {
      writeFileSync(join(root, file), `
        import { describe, test } from 'bun:test'
        describe('DesktopUiPreferencesService', () => {
          test('normalizes old schema files', () => {})
          for (const name of ${JSON.stringify(cases)}) test.skipIf(name === ${JSON.stringify(skip)})(name, () => {})
        })
      `)
      if (skip) await expect(runCheck(check, root)).rejects.toThrow(skip)
      else expect(await runCheck(check, root)).toBe(0)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test.each([
  ['src/server/publicAccess.test.ts', 'device store writes > keep a pending revocation on read failure and release the writer for retry'],
  ['electron/services/publicAccess.test.ts', 'public access settings write protection > does not treat an initial read failure as a corrupt file the user can reset'],
  ['src/server/__tests__/settings.test.ts', 'SettingsService > preserves a concurrent official settings edit made by an older client before publication'],
  ['src/server/__tests__/settings.test.ts', 'Models API > PUT /api/models/current rejects a stale selection after switching providers'],
  ['src/server/__tests__/sessions.test.ts', 'Sessions API > finishes committed deletions across IM accounts when a runtime fails to retire, batch=true'],
  ['src/server/__tests__/remote-host-runtime.test.ts', 'host startup restores an interrupted replacement before the first skill read and stops with its listener'],
  ['src/server/__tests__/provider-runtime-env.test.ts', 'native model fingerprints ignore proxy extensions and track effective overrides'],
  ['src/services/api/traceCapture.storage.test.ts', 'trace updates share the managed settings lease during official activation'],
  ['src/server/services/connectorService.test.ts', 'connector ownership > losing the operation lock while staging an update prevents its rename'],
  ['adapters/common/__tests__/session-store.test.ts', 'SessionStore > isolates identical chat IDs by platform and account through restart and server deletion'],
  ['src/server/services/remoteHostSkillSync.test.ts', 'a replacement missing both the displaced skill and target keeps its recovery evidence'],
  ['src/utils/__tests__/sessionStorageRetention.test.ts', 'session retention transitions > keeps receipts out of the user chain and does not restore them after cleanup'],
])('selects the recovery case in %s', (file, name) => {
  const commands = checks.filter(check => check.command.some(arg => arg.replace(/^\.\//, '') === file))
  expect(commands.some(({ command }) => {
    const index = command.findIndex(arg => arg === '--test-name-pattern' || arg === '-t')
    return index < 0 || new RegExp(command[index + 1]!).test(name)
  })).toBe(true)
})

test('the persistence gate runs the frozen real v1 through v3 databases alongside later fixtures', async () => {
  const root = mkdtempSync(join(tmpdir(), 'index-gate-'))
  const check = checks.find(item => item.title.startsWith('Local index schema'))!
  const dir = join(root, 'src/server/services/localIndex')
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'coordinator.test.ts'), "import { test } from 'bun:test'\ntest('rebuilds v10 family claims', () => {})")
    writeFileSync(join(dir, 'database.test.ts'), `
      import { test } from 'bun:test'
      import { appendFileSync } from 'node:fs'
      for (const name of ['frozen real v1', 'frozen real v2', 'frozen real v3', 'frozen v4']) {
        test(name, () => appendFileSync('executed', name + '\\n'))
      }
    `)
    expect(await runCheck(check, root)).toBe(0)
    expect(await Bun.file(join(root, 'executed')).text()).toBe('frozen real v1\nfrozen real v2\nfrozen real v3\nfrozen v4\n')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('server runner executes root tests once and keeps skills-only restricted to skills', () => {
  const root = mkdtempSync(join(tmpdir(), 'echoflow-server-discovery-'))
  try {
    mkdirSync(join(root, 'src/skills'), { recursive: true })
    mkdirSync(join(root, 'tests/nested'), { recursive: true })
    const files = [
      'src/skills/skill.test.ts',
      'tests/first.test.ts',
      'tests/second.test.tsx',
      'tests/nested/third.test.js',
    ]
    for (const file of files) {
      writeFileSync(join(root, file), "import { test } from 'bun:test'\ntest('runs', () => {})\n")
    }
    // A test may print a subprocess report before the runner writes its own summary.
    appendFileSync(join(root, 'tests/first.test.ts'), "console.error(' 7 pass\\n 0 fail\\nRan 7 tests across 2 files. [1ms]')\n")
    const runner = join(import.meta.dir, 'run-server-tests.ts')
    const run = (...args: string[]) => {
      const result = Bun.spawnSync([process.execPath, '--no-env-file', runner, ...args], {
        cwd: root,
        env: createSandboxedTestEnvironment(join(root, 'home')),
      })
      expect(result.exitCode, result.stderr.toString()).toBe(0)
      return result.stdout.toString()
    }

    const output = run()
    for (const file of files) expect(output).toContain(`[server-tests] ${file}: passed`)
    expect(output).toContain('summary: files=4 passed-tests=4 failed-tests=0 failed-files=0')
    const skills = run('--skills-only')
    expect(skills).toContain('[server-tests] src/skills/skill.test.ts: passed')
    expect(skills).toContain('summary: files=1 passed-tests=1 failed-tests=0 failed-files=0')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
