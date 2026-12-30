import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import * as config from '../utils/echoFlowConfigRoot.js'
import { readStorageMigrationStatus } from './storageMigration.js'
import { discoverHeadlessStorageSources, prepareHeadlessStorage } from './storageStartup.js'

describe.skipIf(process.platform !== 'linux')('in-process headless storage startup', () => {
  let home: string
  let root: string
  let writers: string
  let saved: NodeJS.ProcessEnv
  let homeSpy: { mockRestore(): void }

  beforeEach(async () => {
    saved = { ...process.env }
    home = await realpath(await mkdtemp(join(os.tmpdir(), 'headless-startup-')))
    // Bun caches os.homedir() at launch, independently of later HOME changes.
    homeSpy = spyOn(os, 'homedir').mockReturnValue(home)
    root = join(home, 'selected')
    writers = join(root, 'echoflow-code', 'migrations', 'writers')
    const env = createSandboxedTestEnvironment(home, { CLAUDE_CONFIG_DIR: root })
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, env)
  })

  afterEach(async () => {
    homeSpy.mockRestore()
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, saved)
    await rm(home, { recursive: true, force: true })
  })

  test.serial('retains both XDG profile candidates and refuses unproven ownership before creating a writer', async () => {
    const profiles = ['echoflow-code', 'claude-code-desktop'].map(name => join(process.env.XDG_CONFIG_HOME!, name))
    for (const directory of profiles) {
      await mkdir(directory)
      await writeFile(join(directory, 'opaque.bin'), directory)
    }
    const sources = await discoverHeadlessStorageSources(config.resolveStorageBinding())
    expect(sources).toEqual(profiles.map(directory => ({ directory, markerRoot: directory })))
    await expect(prepareHeadlessStorage()).rejects.toThrow('Unproven or future storage ownership')
    expect(existsSync(writers)).toBe(false)
    for (const directory of profiles) expect(await readFile(join(directory, 'opaque.bin'), 'utf8')).toBe(directory)
  })

  test.serial('retries provider recovery after an invalid receipt without requiring an unrelated user lease', async () => {
    const directory = join(root, 'echoflow-code')
    const file = join(directory, 'settings.json')
    const receipt = join(directory, 'providers.json.pending')
    const userLock = join(root, 'settings.json.lock')
    await mkdir(directory, { recursive: true })
    await writeFile(join(root, 'app.json'), JSON.stringify(config.buildEchoFlowOwnershipMarker()))
    await mkdir(userLock)
    await writeFile(join(userLock, 'sentinel'), 'other editor')
    await writeFile(receipt, '{"version":999}')
    const isolated = await import(`../utils/echoFlowConfigRoot.js?startup=${encodeURIComponent(home)}`) as typeof config
    const startup = await import(`./storageStartup.js?retry=${encodeURIComponent(home)}`) as typeof import('./storageStartup.js')
    const binder = spyOn(config, 'bindStorageRoot').mockImplementation(isolated.bindStorageRoot)
    try {
      const first = await Promise.allSettled([startup.initializeProcessStorage(), startup.initializeProcessStorage()])
      expect(first.map(outcome => outcome.status)).toEqual(['rejected', 'rejected'])
      for (const outcome of first) {
        if (outcome.status === 'rejected') expect(String(outcome.reason)).toContain('version')
      }
      expect(await readFile(receipt, 'utf8')).toBe('{"version":999}')
      expect(await readdir(writers)).toEqual([])
      const contents = '{"model":"partial"}'
      await writeFile(file, contents)
      await writeFile(receipt, JSON.stringify({
        version: 1, beforeIndex: null, afterIndex: 'a'.repeat(64),
        managed: { before: null, beforeHash: null, afterHash: createHash('sha256').update(contents).digest('hex') },
      }))
      await Promise.all([startup.initializeProcessStorage(), startup.initializeProcessStorage()])
      expect(await readdir(writers)).toHaveLength(1)
      expect(existsSync(receipt)).toBe(false)
      expect(existsSync(file)).toBe(false)
      expect(await readFile(join(userLock, 'sentinel'), 'utf8')).toBe('other editor')
    } finally {
      binder.mockRestore()
      await startup.releaseProcessStorage().catch(() => {})
    }
    expect(await readdir(writers)).toEqual([])
  })

  test.serial('recovers failed validation before granting a writer, and preserves shared settings on cleanup', async () => {
    const shared = join(home, '.claude')
    const legacy = join(shared, 'cc-haha')
    await mkdir(legacy, { recursive: true })
    await writeFile(join(shared, 'app.json'), JSON.stringify(config.buildEchoFlowOwnershipMarker()))
    await writeFile(join(legacy, 'opaque.bin'), 'legacy bytes')
    await writeFile(join(shared, 'settings.json'), '{"foreign":true}\n')
    const hooks = { assertQuiescent: async () => {} }
    await expect(prepareHeadlessStorage({ hooks, validateRestrictedStartup: async () => { throw new Error('fixture validation refused') } }))
      .rejects.toThrow('fixture validation refused')
    expect(await readFile(join(legacy, 'opaque.bin'), 'utf8')).toBe('legacy bytes')
    expect(existsSync(writers) ? await readdir(writers) : []).toEqual([])

    const binding = config.resolveStorageBinding()
    const pending = await readStorageMigrationStatus(binding)
    expect(pending?.state).toBe('validation-required')
    const migrationId = pending?.id
    if (!migrationId) throw new Error('Missing pending storage migration ID')

    // Exercise the real binding without permanently pinning other suites to this fixture.
    const isolated: typeof config = await import(`../utils/echoFlowConfigRoot.js?startup=${encodeURIComponent(home)}`)
    const binder = spyOn(config, 'bindStorageRoot').mockImplementation(isolated.bindStorageRoot)
    try {
      let validated = false
      const lease = await prepareHeadlessStorage({ hooks, validateRestrictedStartup: async binding => {
        expect(await readFile(join(binding.internalDir, 'opaque.bin'), 'utf8')).toBe('legacy bytes')
        expect(existsSync(writers) ? await readdir(writers) : []).toEqual([])
        validated = true
      } })
      try {
        expect(validated).toBe(true)
        expect(await readStorageMigrationStatus(binding)).toMatchObject({ id: migrationId, state: 'ready' })
        const entries = await readdir(join(binding.internalDir, 'migrations'))
        expect(entries.filter(name => /^[a-f0-9-]{36}$/.test(name))).toEqual([migrationId])
        expect(isolated.getEchoFlowConfigDir()).toBe(root)
        expect(await readdir(writers)).toHaveLength(1)
        expect((await readdir(shared)).sort()).toEqual(['app.json', 'settings.json'])
        expect(await readFile(join(shared, 'settings.json'), 'utf8')).toBe('{"foreign":true}\n')
      } finally { await lease.release() }
      expect(await readdir(writers)).toEqual([])

      // A subsequent admission can create a receipt but cannot switch the bound root.
      const other = join(home, 'other')
      process.env.CLAUDE_CONFIG_DIR = other
      await expect(prepareHeadlessStorage()).rejects.toThrow('already bound')
      expect(await readdir(join(other, 'echoflow-code', 'migrations', 'writers'))).toEqual([])
    } finally { binder.mockRestore() }
  })
})
