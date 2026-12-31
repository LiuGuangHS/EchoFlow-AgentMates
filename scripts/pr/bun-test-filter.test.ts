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
  const previousAuthority = process.env.XAUTHORITY
  try {
    process.env.XAUTHORITY = 'fixture display/Xauthority'
    mkdirSync(dir)
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'bun report.ts' } }))
    writeFileSync(join(dir, 'report.ts'), `
      const report = process.argv.find(value => value.startsWith('--outputFile.junit=')).split('=')[1]
      if (process.env.ECHOFLOW_RUN_NATIVE_STORAGE_VALIDATION !== '1') process.exit(2)
      if (process.env.XAUTHORITY !== ${JSON.stringify(join(process.cwd(), 'fixture display/Xauthority'))}) process.exit(3)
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
    if (previousAuthority === undefined) delete process.env.XAUTHORITY
    else process.env.XAUTHORITY = previousAuthority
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

test.each([
  ['src/utils/managedEnv.test.ts', 'blocks an uncommitted provider route', 2],
  ['src/utils/managedEnv.test.ts', 'rejects damaged UTF-8', 2],
  ['src/utils/managedEnv.test.ts', 'settings cannot re-enable interrupted turn recovery', 2],
  ['src/utils/settings/__tests__/updateSettingsRawFallback.test.ts', 'CLI settings writeback', 10],
  ['src/utils/settings/__tests__/updateSettingsRawFallback.test.ts', 'never poisons parses', 1],
  ['src/services/storageMigration.test.ts', 'precise storage metadata', 4],
  ['src/utils/storageMigrationMetadata.test.ts', 'relocation records', 2],
  ['src/utils/storageRelocations.test.ts', 'relocation readers', 1],
  ['src/utils/sessionArchiveStore.test.ts', 'archive protection', 7],
  ['src/utils/cleanup.sessionArchive.test.ts', 'retention rechecks the', 8],
  ['src/utils/lockfile.test.ts', 'delayed mkdir acknowledgement', 1],
  ['src/utils/lockfile.test.ts', 'exit before claim', 2],
  ['src/utils/__tests__/sessionStorageRetention.test.ts', 'refuses a delivery receipt', 2],
  ['src/utils/sessionMessageInbox.test.ts', 'outside the resumed context window', 1],
  ['src/server/services/teamPlanRuntime.supervisor.test.ts', 'detached workers keep unread mail', 1],
  ['src/server/services/connectorsPersistence.test.ts', 'connector ownership is rechecked', 1],
  ['src/server/services/voice/vocabulary/store.test.ts', 'future version installed', 1],
  ['src/server/services/localIndex/database.test.ts', 'frozen real v', 3],
  ['src/server/__tests__/settings.test.ts', 'provider selected by the caller', 4],
  ['src/server/__tests__/settings.test.ts', 'provider change between catalog', 2],
  ['src/server/__tests__/settings.test.ts', 'obsolete automatic fallback', 1],
  ['src/server/__tests__/settings.test.ts', 'rechecks the index before publishing', 2],
  ['src/server/__tests__/settings.test.ts', 'confirms publication despite', 3],
  ['src/server/services/scheduledTaskFileLock.test.ts', 'lease replaced before the first renewal', 1],
  ['src/server/services/scheduledTaskFileLock.test.ts', 'rename retry rechecks', 3],
  ['src/server/services/scheduledTaskFileLock.test.ts', 'precise task extensions', 2],
  ['src/server/__tests__/persistence-upgrade.test.ts', 'PowerShell UTF-16LE', 3],
  ['src/server/__tests__/persistence-upgrade.test.ts', 'precise JSON', 3],
  ['src/server/__tests__/persistence-upgrade.test.ts', 'precise provider', 1],
  ['src/server/__tests__/persistence-upgrade.test.ts', 'duplicate key cannot', 3],
  ['src/server/__tests__/persistence-upgrade.test.ts', 'rounded schema', 1],
  ['src/server/__tests__/persistence-upgrade.test.ts', 'duplicate recovery', 1],
  ['src/server/__tests__/persistence-upgrade.test.ts', 'rename recovers a coherent provider choice', 3],
  ['src/server/__tests__/provider-runtime-env.test.ts', 'synchronous provider readers', 4],
  ['src/server/__tests__/provider-runtime-env.test.ts', 'clears prior account aliases', 1],
  ['src/server/__tests__/provider-write-guard.test.ts', 'provider write guard', 3],
  ['src/services/connectors/pluginBridge.compatibility.test.ts', 'preserves concurrent plugin choices and defaults', 4],
  ['src/services/plugins/pluginOperations.test.ts', 'preserves concurrent plugin choices', 4],
  ['src/utils/plugins/pluginInstallationHelpers.compatibility.test.ts', 'install preserves concurrent choices', 2],
  ['src/utils/plugins/pluginInstallationHelpers.compatibility.test.ts', 'cache publication', 8],
  ['src/utils/plugins/pluginInstallationHelpers.compatibility.test.ts', 'selected install', 4],
  ['src/services/plugins/pluginOperations.test.ts', 'plugin update', 5],
  ['src/services/connectors/pluginBridge.compatibility.test.ts', 'startup sync', 10],
  ['src/services/connectors/pluginBridge.compatibility.test.ts', 'connector replacement', 4],
  ['src/services/connectors/pluginBridge.compatibility.test.ts', 'ZIP replacement', 3],
  ['src/services/connectors/pluginBridge.compatibility.test.ts', 'cache-only startup', 2],
  ['src/utils/plugins/installedPluginsManager.test.ts', 'only legacy registry has', 4],
  ['src/utils/plugins/installedPluginsManager.test.ts', 'preserves flat V1 contents', 2],
  ['src/utils/plugins/installedPluginsManager.test.ts', 'promotes a BOM legacy V2', 1],
  ['src/utils/plugins/marketplaceManager.test.ts', 'a newer marketplace choice', 1],
  ['src/utils/plugins/marketplaceManager.test.ts', 'toggling marketplace updates', 1],
  ['src/utils/plugins/marketplaceManager.test.ts', 'marketplace intent', 6],
  ['src/utils/plugins/marketplaceManager.test.ts', 'marketplace removal', 8],
  ['src/utils/plugins/marketplaceManager.test.ts', 'inline marketplace publication', 3],
  ['src/utils/plugins/marketplaceManager.test.ts', 'standalone marketplace', 4],
  ['src/services/connectors/businessApi.test.ts', 'connector permissions honor a BOM', 1],
  ['src/server/services/connectorService.custom.test.ts', 'persists tool policy across restart', 1],
  ['src/utils/echoFlowConfigRoot.binding.test.ts', 'app.json', 9],
  ['src/server/services/sessionCollaborationService.test.ts', 'restart pauses unknown admissions', 1],
  ['src/server/services/sessionCollaborationService.test.ts', 'unknown delivery stays accepted', 1],
  ['src/server/__tests__/sessions.test.ts', 'blocks a stale clear', 2],
  ['src/server/__tests__/sessions.test.ts', 'lifetime when another service deletes the session', 2],
  ['src/server/__tests__/sessions.test.ts', 'between clear admission and the archive lock', 1],
  ['src/server/__tests__/sessions.test.ts', 'rejects a clear when delayed metadata reads', 1],
  ['src/server/__tests__/sessions.test.ts', 'rejects a staged rewind', 3],
  ['src/server/__tests__/sessions.test.ts', 'rewind keeps a committed trim', 1],
  ['src/server/__tests__/sessions.test.ts', 'when the transcript changes during file restore', 2],
  ['src/services/api/traceCapture.storage.test.ts', 'share the managed settings lease', 1],
  ['mobile/src/state/workspaceStorage.test.ts', 'a version 1 manifest without follow-ups', 1],
  ['mobile/src/state/nativeTaskDrafts.test.ts', 'a newer document stays read-only', 1],
  ['src/services/storageStartup.inProcess.test.ts', 'retries provider recovery', process.platform === 'linux' ? 1 : 0],
] as const)('requires the selected JUnit cases for %s: %s', (file, fragment, expected) => {
  const selected = checks.filter(check => check.command.includes('./' + file))
  expect(selected).toHaveLength(expected ? 1 : 0)
  if (!expected) return
  const { command, required } = selected[0]!
  const index = command.indexOf('--test-name-pattern')
  const filter = index < 0 ? null : new RegExp(command[index + 1]!)
  let count = 0
  for (const entry of required?.[file] ?? []) {
    const name = typeof entry === 'string' ? entry : entry.name
    if (filter) expect(name).toMatch(filter)
    if (name.includes(fragment)) count += typeof entry === 'string' ? 1 : entry.count
  }
  expect(count).toBe(expected)
})

test.each([
  ['src/features/taskInbox/inboxReminders.test.ts', 'inbox reminder storage > retains extensions and refuses to clear another window’s later reminder'],
  ['src/lib/workspace/persistence.test.ts', 'bridge > isolates review source extensions by tab and exact turn when storage changes before flush'],
  ['src/lib/workspace/persistenceBridge.test.ts', 'workspace writer lifecycle > leaves an uncertain workspace copy untouched on pagehide'],
  ['src/lib/workspace/persistenceBridge.test.ts', 'workspace writer lifecycle > checks the global schema again when another window upgrades before flush'],
])('requires the desktop workspace JUnit result for %s: %s', (file, name) => {
  const selected = checks.filter(check => check.cwd === 'desktop' && check.command.includes(file))
  expect(selected).toHaveLength(1)
  expect(selected[0]!.required?.[file]).toContain(name)
})

test('plugin toggles and stale clears match Bun parameterized JUnit names', async () => {
  const root = mkdtempSync(join(tmpdir(), 'persistence-matrix-'))
  const plugins = 'src/services/plugins/pluginOperations.test.ts'
  const sessions = 'src/server/__tests__/sessions.test.ts'
  try {
    mkdirSync(join(root, 'src/services/plugins'), { recursive: true })
    mkdirSync(join(root, 'src/server/__tests__'), { recursive: true })
    writeFileSync(join(root, sessions), `
      import { describe, test } from 'bun:test'
      describe('SessionService', () => {
        test.each([0, 365])('blocks a stale clear after explicit deletion, retention=%i', () => {})
      })
    `)
    const clears = checks.flatMap(check => check.required?.[sessions] ?? [])
      .filter(entry => typeof entry === 'string' && entry.includes('blocks a stale clear'))
    const check = {
      title: 'plugin and session parameterized regressions',
      command: ['bun', 'test', '--isolate', './' + plugins, './' + sessions],
      required: { [sessions]: clears, [plugins]: checks.flatMap(item => item.required?.[plugins] ?? []) },
    }
    for (const includeProject of [false, true]) {
      writeFileSync(join(root, plugins), `
        import { describe, test } from 'bun:test'
        describe('shared plugin operations', () => {
          test('uninstall preserves concurrent plugin choices while loading the disabled connector', () => {})
          test.each(['removed', 'replaced'])('plugin update rejects a %s installation after staging', () => {})
          test('plugin update repairs a missing versioned cache before claiming success', () => {})
          test.each(['empty', 'marker'])('plugin update retains commit metadata after repairing an incomplete cache (%s)', () => {})
          const id = 'office-feishu@echoflow-connectors'
          const rows = [{ id, scope: 'user' }, { id: 'fixture@builtin', scope: 'user' }]
          if (${includeProject}) rows.push({ id, scope: 'project' })
          test.each(rows)('$scope toggle of $id preserves concurrent plugin choices', () => {})
        })
      `)
      if (includeProject) expect(await runCheck(check, root)).toBe(0)
      else await expect(runCheck(check, root)).rejects.toThrow('toggle of')
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a boolean model matrix requires both same-name Bun JUnit results and rejects extra or skipped rows', async () => {
  const root = mkdtempSync(join(tmpdir(), 'model-gate-'))
  const file = 'settings.test.ts'
  const name = 'publishes after checking (custom=%s)'
  const check = {
    title: 'model selection',
    command: ['bun', 'test', './' + file],
    required: { [file]: [{ name: 'Models API > ' + name, count: 2 }] },
  }
  try {
    for (const rows of [[false], [true, false, true], [false, null], [false, true]]) {
      writeFileSync(join(root, file), `
        import { describe, test } from 'bun:test'
        describe('Models API', () => {
          test('neighbor', () => {})
          for (const value of ${JSON.stringify(rows)}) {
            test.skipIf(value === null)(${JSON.stringify(name)}, () => {})
          }
        })
      `)
      if (rows.length === 2 && rows[1] === true) expect(await runCheck(check, root)).toBe(0)
      else await expect(runCheck(check, root)).rejects.toThrow(name)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the persistence gate runs the frozen real v1 through v3 databases alongside later fixtures', async () => {
  const root = mkdtempSync(join(tmpdir(), 'index-gate-'))
  const check = checks.find(item => item.title.startsWith('Local index schema'))!
  const dir = join(root, 'src/server/services/localIndex')
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'coordinator.test.ts'), "import { test } from 'bun:test'\ntest('rebuilds v10 family claims', () => {})")
    for (const state of ['missing', 'skipped', 'passing']) {
      writeFileSync(join(dir, 'database.test.ts'), `
        import { describe, test } from 'bun:test'
        import { appendFileSync } from 'node:fs'
        describe('local index database', () => {
          const record = version => appendFileSync('${state}', version + '\\n')
          if ('${state}' !== 'missing') {
            test.skipIf('${state}' === 'skipped')('upgrades a frozen real v1 database to current without replaying v1 or losing rows', () => record(1))
          }
          test('upgrades a frozen real v2 database to current without losing session or locator rows', () => record(2))
          test('upgrades a frozen real v3 database to current, keeping activity rows', () => record(3))
          test('upgrades a frozen v4 cache additively and preserves its existing rows', () => record(4))
        })
      `)
      if (state === 'passing') expect(await runCheck(check, root)).toBe(0)
      else await expect(runCheck(check, root)).rejects.toThrow('frozen real v1')
      expect(await Bun.file(join(root, state)).text()).toBe(state === 'passing' ? '1\n2\n3\n4\n' : '2\n3\n4\n')
    }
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
