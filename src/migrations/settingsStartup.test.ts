import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unwatchFile, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import { getOriginalCwd, getProjectRoot, setOriginalCwd, setProjectRoot } from '../bootstrap/state.js'
import * as auth from '../utils/auth.js'
import { _setGlobalConfigCacheForTesting, enableConfigs } from '../utils/config.js'
import { getGlobalClaudeFile } from '../utils/env.js'
import { getFsImplementation, setFsImplementation } from '../utils/fsOperations.js'
import * as gitignore from '../utils/git/gitignore.js'
import * as models from '../utils/model/model.js'
import * as releaseNotes from '../utils/releaseNotes.js'
import * as managedPath from '../utils/settings/managedPath.js'
import { resetSettingsCache } from '../utils/settings/settingsCache.js'
import { runMigrations } from './runMigrations.js'

let home: string
let globalFile: string
let userFile: string
let projectA: string
let projectB: string

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'cli-migrations-')))
  globalFile = join(home, '.claude', '.claude.json')
  userFile = join(home, '.claude', 'settings.json')
  projectA = join(home, 'a')
  projectB = join(home, 'b')
  for (const dir of [home, projectA, projectB]) mkdirSync(join(dir, '.claude'), { recursive: true })
})

afterEach(() => rmSync(home, { recursive: true, force: true }))

function localFile(project: string) {
  return join(project, '.claude', 'settings.local.json')
}

function projectKey(project: string) {
  return project.replaceAll('\\', '/')
}

function read(file: string) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function write(file: string, value: unknown) {
  writeFileSync(file, JSON.stringify(value))
}

function environment() {
  return createSandboxedTestEnvironment(home, {
    NODE_ENV: 'production',
    CLAUDE_CODE_SIMPLE: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    ANTHROPIC_API_KEY: 'sk-test-migrations',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
  })
}

function startCli(project = projectA) {
  const child = Bun.spawnSync([
    process.execPath, '--no-env-file', '--no-install',
    join(import.meta.dir, '__fixtures__', 'settingsStartup.ts'),
  ], { cwd: project, env: environment(), timeout: 15_000 })
  expect(child.exitCode, child.stderr.toString()).toBe(0)
  return JSON.parse(child.stdout.toString())
}

async function migrate(edit?: { after: string; patch: object }): Promise<{ disabled?: string }> {
  const original = { ...process.env }
  const cwd = getOriginalCwd()
  const root = getProjectRoot()
  const fs = getFsImplementation()
  using ignore = spyOn(gitignore, 'addFileGlobRuleToGitignore').mockResolvedValue(undefined)
  using managed = spyOn(managedPath, 'getManagedFilePath').mockReturnValue(join(home, 'managed'))
  using dropIns = spyOn(managedPath, 'getManagedSettingsDropInDir').mockReturnValue(join(home, 'managed.d'))
  using changelog = spyOn(releaseNotes, 'migrateChangelogFromConfig')
  try {
    Object.assign(process.env, environment())
    delete process.env.DISABLE_AUTOUPDATER
    setOriginalCwd(projectA)
    setProjectRoot(projectA)
    getGlobalClaudeFile.cache.clear?.()
    _setGlobalConfigCacheForTesting(null)
    resetSettingsCache()
    enableConfigs()
    if (edit) {
      // A different writer publishes immediately after the selected rename.
      setFsImplementation({
        ...fs,
        renameSync(from, to) {
          fs.renameSync(from, to)
          const bridge = to === globalFile && edit.after === 'bridge' && read(globalFile).remoteControlAtStartup
          if (bridge || basename(to) === edit.after) {
            setFsImplementation(fs)
            write(globalFile, { ...read(globalFile), ...edit.patch })
          }
        },
      })
    }
    runMigrations()
    await changelog.mock.results[0]?.value
    return { disabled: process.env.DISABLE_AUTOUPDATER }
  } finally {
    setFsImplementation(fs)
    unwatchFile(globalFile)
    setOriginalCwd(cwd)
    setProjectRoot(root)
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key]
    Object.assign(process.env, original)
    getGlobalClaudeFile.cache.clear?.()
    _setGlobalConfigCacheForTesting(null)
    resetSettingsCache()
  }
}

test('version 10 upgrades once while project approvals follow A → B → A', () => {
  const a = projectKey(projectA)
  const b = projectKey(projectB)
  const pending = { enableAllProjectMcpServers: false, disabledMcpjsonServers: ['b'] }
  write(globalFile, {
    migrationVersion: 10, autoUpdates: false, bypassPermissionsModeAccepted: true,
    replBridgeEnabled: true, future: { keep: true },
    projects: {
      [a]: { enableAllProjectMcpServers: true, enabledMcpjsonServers: ['one', 'two'], future: 1 },
      [b]: pending,
    },
  })
  write(userFile, { env: { OTHER: 'keep', DISABLE_AUTOUPDATER: '0' }, extension: 42 })
  write(localFile(projectA), { enableAllProjectMcpServers: false, enabledMcpjsonServers: ['first', 'one'], extension: 7 })
  expect(startCli().disabled).toBe('1')
  const upgraded = read(globalFile)
  expect(upgraded).toMatchObject({ migrationVersion: 11, future: { keep: true }, remoteControlAtStartup: true })
  expect(upgraded).not.toHaveProperty('autoUpdates')
  expect(upgraded).not.toHaveProperty('bypassPermissionsModeAccepted')
  expect(upgraded.projects).toEqual({ [a]: { future: 1 }, [b]: pending })
  expect(read(userFile)).toEqual({
    env: { OTHER: 'keep', DISABLE_AUTOUPDATER: '1' }, extension: 42, skipDangerousModePermissionPrompt: true,
  })
  const localA = readFileSync(localFile(projectA), 'utf8')
  expect(JSON.parse(localA)).toEqual({
    enableAllProjectMcpServers: false, enabledMcpjsonServers: ['first', 'one', 'two'], extension: 7,
  })
  expect(existsSync(localFile(projectB))).toBe(false)
  startCli(projectB)
  expect(read(localFile(projectB))).toEqual(pending)
  expect(read(globalFile).projects).toEqual({ [a]: { future: 1 }, [b]: {} })
  const done = readFileSync(globalFile, 'utf8')
  startCli(projectA)
  expect(readFileSync(globalFile, 'utf8')).toBe(done)
  expect(readFileSync(localFile(projectA), 'utf8')).toBe(localA)
}, 30_000)

test('v0.7.7 version 11 leftovers migrate without replaying unrelated upgrades', async () => {
  write(globalFile, {
    migrationVersion: 11, autoUpdates: false, bypassPermissionsModeAccepted: true, replBridgeEnabled: true,
  })
  await migrate()
  expect(read(globalFile)).toEqual({ migrationVersion: 11, replBridgeEnabled: true })
  expect(read(userFile)).toEqual({ env: { DISABLE_AUTOUPDATER: '1' }, skipDangerousModePermissionPrompt: true })
})

test('retry preserves an explicit choice to show the permissions prompt', async () => {
  write(globalFile, { migrationVersion: 11, bypassPermissionsModeAccepted: true })
  write(userFile, { skipDangerousModePermissionPrompt: false, extension: true })
  await migrate()
  expect(read(userFile)).toEqual({ skipDangerousModePermissionPrompt: false, extension: true })
  expect(read(globalFile)).toEqual({ migrationVersion: 11 })
})

test.each([10, 11])('migration from version %i keeps precise extensions and unrelated history', async version => {
  const b = projectKey(projectB)
  const other = { history: ['untouched'], enabledMcpjsonServers: ['on'] }
  const projects = JSON.stringify({ [b]: other })
  writeFileSync(globalFile, `{"sequence":9007199254740993,"migrationVersion":${version},"autoUpdates":false,"projects":${projects}}`)
  await migrate()
  expect(read(globalFile).projects[b]).toEqual(other)
  expect(readFileSync(globalFile, 'utf8')).toContain('9007199254740993')
  expect(read(globalFile)).not.toHaveProperty('autoUpdates')
  expect(read(globalFile).migrationVersion).toBe(11)
})

test('a new profile records the completed migrations once', async () => {
  await migrate()
  const current = read(globalFile)
  expect(current.migrationVersion).toBe(11)
  await migrate()
  expect(read(globalFile)).toEqual(current)
  expect(existsSync(userFile)).toBe(false)
})

test('an occupied config lock defers the bridge update and leaves all source bytes intact', async () => {
  const source = '{"migrationVersion":10,"replBridgeEnabled":true,"future":9007199254740993}'
  writeFileSync(globalFile, source)
  mkdirSync(globalFile + '.lock')
  await migrate()
  expect(readFileSync(globalFile, 'utf8')).toBe(source)
  rmSync(globalFile + '.lock', { recursive: true })
  await migrate()
  expect(read(globalFile)).toMatchObject({ migrationVersion: 11, remoteControlAtStartup: true })
  expect(readFileSync(globalFile, 'utf8')).toContain('9007199254740993')
})

test('a blocked model write leaves its marker pending and retries after release', async () => {
  write(globalFile, { migrationVersion: 10 })
  write(userFile, { model: 'sonnet[1m]', future: 'keep' })
  mkdirSync(userFile + '.lock')
  await migrate()
  expect(read(globalFile).migrationVersion).toBe(10)
  expect(read(globalFile)).not.toHaveProperty('sonnet1m45MigrationComplete')
  expect(read(userFile)).toEqual({ model: 'sonnet[1m]', future: 'keep' })
  rmSync(userFile + '.lock', { recursive: true })
  await migrate()
  expect(read(userFile)).toEqual({ model: 'sonnet-4-5-20250929[1m]', future: 'keep' })
  expect(read(globalFile)).toMatchObject({ migrationVersion: 11, sonnet1m45MigrationComplete: true })
})

test('old model preferences migrate without changing the project pin or extension bytes', async () => {
  using pro = spyOn(auth, 'isProSubscriber').mockReturnValue(true)
  const local = { model: 'older-project-model' }
  write(localFile(projectA), local)
  writeFileSync(globalFile, '{"migrationVersion":10,"numStartups":5,"sequence":9007199254740993}')
  writeFileSync(userFile, '{"model":"sonnet-4-5-20250929[1m]","future":9007199254740995}')
  await migrate()
  expect(read(userFile).model).toBe('sonnet[1m]')
  expect(readFileSync(userFile, 'utf8')).toContain('9007199254740995')
  expect(read(localFile(projectA))).toEqual(local)
  expect(read(globalFile)).toMatchObject({ migrationVersion: 11, opusProMigrationComplete: true })
  expect(readFileSync(globalFile, 'utf8')).toContain('9007199254740993')
})

test('the default absorbs an old explicit model only when it resolves to that same model', async () => {
  using merge = spyOn(models, 'isOpus1mMergeEnabled').mockReturnValue(true)
  using defaults = spyOn(models, 'getDefaultMainLoopModelSetting').mockReturnValue('opus[1m]')
  write(globalFile, { migrationVersion: 10 })
  write(userFile, { model: 'claude-opus-4-1', future: 77 })
  await migrate()
  expect(read(userFile)).toEqual({ future: 77 })
  expect(read(globalFile).legacyOpusMigrationTimestamp).toBeGreaterThan(0)
  expect(read(globalFile).migrationVersion).toBe(11)
})

test('default migration without a custom model leaves the user settings absent', async () => {
  using pro = spyOn(auth, 'isProSubscriber').mockReturnValue(true)
  write(globalFile, { migrationVersion: 10 })
  await migrate()
  expect(read(globalFile).opusProMigrationTimestamp).toBeGreaterThan(0)
  expect(existsSync(userFile)).toBe(false)
})

test('an upgrade between old migration steps fences later changes', async () => {
  write(globalFile, { migrationVersion: 10, replBridgeEnabled: true })
  await migrate({ after: '.claude.json', patch: { migrationVersion: 12, future: true } })
  const result = read(globalFile)
  expect(result).toMatchObject({ migrationVersion: 12, replBridgeEnabled: true, future: true })
  expect(result).not.toHaveProperty('sonnet1m45MigrationComplete')
  expect(result).not.toHaveProperty('remoteControlAtStartup')
})

test('an invalid permission preference leaves the consent pending', async () => {
  const source = { migrationVersion: 11, bypassPermissionsModeAccepted: true }
  write(globalFile, source)
  write(userFile, { skipDangerousModePermissionPrompt: 'invalid' })
  await migrate()
  expect(read(globalFile)).toEqual(source)
  expect(read(userFile).skipDangerousModePermissionPrompt).toBe('invalid')
})

test.each(['-1', '11.0000000000000001', '12,"migrationVersion":11'])(
  'invalid or ambiguous migration version %s leaves the source and settings intact',
  async version => {
    const before = `{"migrationVersion":${version},"autoUpdates":false}`
    writeFileSync(globalFile, before)
    await migrate()
    expect(readFileSync(globalFile, 'utf8')).toBe(before)
    expect(existsSync(userFile)).toBe(false)
  },
)

test('a legacy disabled updater migrates once and respects later settings changes', async () => {
  write(globalFile, { migrationVersion: 11, autoUpdaterStatus: 'disabled', future: true })
  expect((await migrate()).disabled).toBe('1')
  expect(read(userFile)).toEqual({ env: { DISABLE_AUTOUPDATER: '1' } })
  expect(read(globalFile).future).toBe(true)
  write(userFile, { env: { DISABLE_AUTOUPDATER: '0' } })
  await migrate()
  expect(read(userFile).env.DISABLE_AUTOUPDATER).toBe('0')
})

test('project-only recovery at version 11 preserves other project data', async () => {
  const a = projectKey(projectA)
  const b = projectKey(projectB)
  const other = { history: ['old'], enabledMcpjsonServers: ['pending'] }
  write(globalFile, {
    migrationVersion: 11,
    projects: { [a]: { enableAllProjectMcpServers: false, disabledMcpjsonServers: [] }, [b]: other },
  })
  await migrate()
  expect(read(localFile(projectA))).toEqual({ enableAllProjectMcpServers: false })
  expect(read(globalFile).projects).toEqual({ [a]: { disabledMcpjsonServers: [] }, [b]: other })
})

test('future version 12 blocks global, project and changelog migration writes', async () => {
  const future = {
    migrationVersion: 12, autoUpdates: false, bypassPermissionsModeAccepted: true,
    cachedChangelog: 'future', replBridgeEnabled: true,
    projects: { [projectKey(projectA)]: { enabledMcpjsonServers: ['future'] } },
  }
  write(globalFile, future)
  const result = await migrate()
  expect(readFileSync(globalFile, 'utf8')).toBe(JSON.stringify(future))
  expect(existsSync(userFile)).toBe(false)
  expect(existsSync(localFile(projectA))).toBe(false)
  expect(result.disabled).toBeUndefined()
})

test('a failed changelog write keeps its source until a successful restart', async () => {
  const source = { migrationVersion: 11, cachedChangelog: 'keep old release notes' }
  write(globalFile, source)
  const destination = join(home, '.claude', 'cache', 'changelog.md')
  mkdirSync(destination, { recursive: true })
  await migrate()
  expect(read(globalFile)).toEqual(source)
  rmSync(destination, { recursive: true })
  await migrate()
  expect(readFileSync(destination, 'utf8')).toBe(source.cachedChangelog)
  expect(read(globalFile)).toEqual({ migrationVersion: 11 })
})

test('an interrupted cache file is kept for recovery, a valid newer copy is never overwritten', async () => {
  const source = { migrationVersion: 11, cachedChangelog: 'older' }
  write(globalFile, source)
  const destination = join(home, '.claude', 'cache', 'changelog.md')
  mkdirSync(join(home, '.claude', 'cache'))
  writeFileSync(destination, '')
  await migrate()
  expect(read(globalFile)).toEqual(source)
  const current = '## 0.9.1\n- newer release'
  writeFileSync(destination, current)
  await migrate()
  expect(readFileSync(destination, 'utf8')).toBe(current)
  expect(read(globalFile)).toEqual({ migrationVersion: 11 })
})

test('both user write failures preserve the source and environment, then retry on restart', () => {
  const initial = { migrationVersion: 10, autoUpdates: false, bypassPermissionsModeAccepted: true, future: 8 }
  write(globalFile, initial)
  writeFileSync(userFile, '{')
  const result = startCli()
  expect(read(globalFile)).toMatchObject(initial)
  expect(readFileSync(userFile, 'utf8')).toBe('{')
  expect(result.disabled).toBeUndefined()
  write(userFile, { extension: 4 })
  expect(startCli().disabled).toBe('1')
  expect(read(userFile)).toEqual({ extension: 4, env: { DISABLE_AUTOUPDATER: '1' }, skipDangerousModePermissionPrompt: true })
  expect(read(globalFile).migrationVersion).toBe(11)
}, 20_000)

test('a failed project write retries after a partially successful unversioned migration', async () => {
  const projects = { [projectKey(projectA)]: { enabledMcpjsonServers: ['old'], disabledMcpjsonServers: ['off'] } }
  write(globalFile, { autoUpdates: false, projects })
  const file = localFile(projectA)
  writeFileSync(file, '{')
  await migrate()
  const pending = read(globalFile)
  expect(pending.projects).toEqual(projects)
  expect(pending).not.toHaveProperty('migrationVersion')
  expect(pending).not.toHaveProperty('autoUpdates')
  expect(read(userFile)).toEqual({ env: { DISABLE_AUTOUPDATER: '1' } })
  write(userFile, { env: { DISABLE_AUTOUPDATER: '0' } })
  write(file, { enabledMcpjsonServers: ['new', 'old'], disabledMcpjsonServers: ['other'] })
  await migrate()
  expect(read(file)).toEqual({ enabledMcpjsonServers: ['new', 'old'], disabledMcpjsonServers: ['other', 'off'] })
  expect(read(userFile).env.DISABLE_AUTOUPDATER).toBe('0')
  expect(read(globalFile).migrationVersion).toBe(11)
})

test('failed bypass write preserves the old acceptance while a separate project succeeds', async () => {
  const a = projectKey(projectA)
  write(globalFile, {
    migrationVersion: 10, bypassPermissionsModeAccepted: true,
    projects: { [a]: { enabledMcpjsonServers: ['local'] } },
  })
  writeFileSync(userFile, '{')
  await migrate()
  expect(read(globalFile)).toMatchObject({ migrationVersion: 10, bypassPermissionsModeAccepted: true, projects: { [a]: {} } })
  expect(read(localFile(projectA))).toEqual({ enabledMcpjsonServers: ['local'] })
})

test('native protection and explicit false bypass are preserved', async () => {
  const initial = { autoUpdates: false, autoUpdatesProtectedForNative: true, bypassPermissionsModeAccepted: false }
  write(globalFile, initial)
  expect((await migrate()).disabled).toBeUndefined()
  expect(read(globalFile)).toMatchObject({ ...initial, migrationVersion: 11 })
  expect(existsSync(userFile)).toBe(false)
})

test('an existing trusted bypass approval needs no user settings write', async () => {
  write(globalFile, { migrationVersion: 11, bypassPermissionsModeAccepted: true })
  write(localFile(projectA), { skipDangerousModePermissionPrompt: true })
  await migrate()
  expect(read(globalFile)).toEqual({ migrationVersion: 11 })
  expect(existsSync(userFile)).toBe(false)
})

for (const { source, patch } of [
  { source: { autoUpdates: false }, patch: { autoUpdates: true } },
  { source: { autoUpdates: false }, patch: { autoUpdatesProtectedForNative: true } },
  { source: { bypassPermissionsModeAccepted: true }, patch: { bypassPermissionsModeAccepted: false } },
]) {
  test(`concurrent ${Object.keys(patch)[0]} edit survives cleanup and version publication`, async () => {
    const initial = { migrationVersion: 10, ...source }
    write(globalFile, initial)
    await migrate({ after: 'settings.json', patch })
    expect(read(globalFile)).toMatchObject({ ...initial, ...patch })
  })
}

test('a concurrent upgrade to 12 stops cleanup and subsequent settings writes', async () => {
  const initial = {
    migrationVersion: 10, autoUpdates: false, bypassPermissionsModeAccepted: true,
    projects: { [projectKey(projectA)]: { enabledMcpjsonServers: ['pending'] } },
  }
  write(globalFile, initial)
  await migrate({ after: 'settings.json', patch: { migrationVersion: 12 } })
  expect(read(globalFile)).toEqual({ ...initial, migrationVersion: 12 })
  expect(read(userFile)).toEqual({ env: { DISABLE_AUTOUPDATER: '1' } })
  expect(existsSync(localFile(projectA))).toBe(false)
})

test('a concurrent upgrade to 12 also stops project cleanup', async () => {
  const projects = { [projectKey(projectA)]: { enableAllProjectMcpServers: true } }
  write(globalFile, { migrationVersion: 10, projects })
  await migrate({ after: 'settings.local.json', patch: { migrationVersion: 12 } })
  expect(read(globalFile)).toEqual({ migrationVersion: 12, projects })
})

test('the final version write rechecks the disk and leaves a newer changelog alone', async () => {
  write(globalFile, { migrationVersion: 10, replBridgeEnabled: true, cachedChangelog: 'old' })
  await migrate({ after: 'bridge', patch: { migrationVersion: 12, cachedChangelog: 'new' } })
  expect(read(globalFile)).toMatchObject({ migrationVersion: 12, remoteControlAtStartup: true, cachedChangelog: 'new' })
  expect(existsSync(join(home, '.claude', 'cache', 'changelog.md'))).toBe(false)
})

test('a legacy preference restored just before version publication remains pending', async () => {
  write(globalFile, { migrationVersion: 10, autoUpdates: false, replBridgeEnabled: true })
  await migrate({ after: 'bridge', patch: { autoUpdates: false } })
  expect(read(globalFile)).toMatchObject({ migrationVersion: 10, autoUpdates: false })
  await migrate()
  expect(read(globalFile).migrationVersion).toBe(11)
  expect(read(globalFile)).not.toHaveProperty('autoUpdates')
})

test('a project edit between publication and cleanup survives, including newly added approvals', async () => {
  const a = projectKey(projectA)
  write(globalFile, { migrationVersion: 10, projects: { [a]: { enabledMcpjsonServers: ['old'] } } })
  const projects = { [a]: { enabledMcpjsonServers: ['old', 'new'], disabledMcpjsonServers: ['off'], future: true } }
  await migrate({ after: 'settings.local.json', patch: { projects } })
  expect(read(globalFile)).toMatchObject({ migrationVersion: 10, projects })
  await migrate()
  expect(read(localFile(projectA))).toEqual({ enabledMcpjsonServers: ['old', 'new'], disabledMcpjsonServers: ['off'] })
  expect(read(globalFile).projects[a]).toEqual({ future: true })
  expect(read(globalFile).migrationVersion).toBe(11)
})
