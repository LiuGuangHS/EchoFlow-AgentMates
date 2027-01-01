import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import { PRODUCT_IDENTITY } from '../utils/productIdentity.generated'

const repository = resolve(import.meta.dir, '../..')
const sandboxes: string[] = []

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'echoflow-startup-'))
  sandboxes.push(home)
  const root = join(home, 'storage')
  const env = createSandboxedTestEnvironment(home, { CLAUDE_CONFIG_DIR: root })
  return { home, root, env }
}

async function child(args: string[], env: Record<string, string>) {
  const process = Bun.spawn([Bun.which('bun') ?? globalThis.process.execPath, '--no-env-file', ...args], {
    cwd: repository, env, stdout: 'pipe', stderr: 'pipe',
    timeout: 10_000,
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited,
  ])
  return { stdout, stderr, code }
}

const prelude = `
  globalThis.fetch = async () => { throw new Error('Unexpected network request') }
  const { readdir } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { initializeProcessStorage, releaseProcessStorage } = await import('./src/services/storageStartup.ts')
  const { getEchoFlowConfigDir, getEchoFlowInternalDir } = await import('./src/utils/echoFlowConfigRoot.ts')
`

afterEach(() => {
  for (const home of sandboxes.splice(0)) rmSync(home, { recursive: true, force: true })
})

describe('headless storage startup', () => {
  test('initializes v0.7.7 Windows Local beside a cache-only Roaming profile', async () => {
    const { env } = fixture()
    const local = join(env.LOCALAPPDATA!, PRODUCT_IDENTITY.storageName)
    const roaming = join(env.APPDATA!, PRODUCT_IDENTITY.legacyDesktopPackageNames[0])
    mkdirSync(local, { recursive: true })
    mkdirSync(join(roaming, 'Cache'), { recursive: true })
    writeFileSync(join(local, 'app.json'), JSON.stringify({ owner: PRODUCT_IDENTITY.storageName, appId: 'com.echoflow.code.desktop', schemaVersion: 1 }))
    writeFileSync(join(local, 'settings.json'), '{"custom":true}')
    writeFileSync(join(roaming, 'Cache', 'data_0'), 'cache')
    const result = await child(['--eval', prelude + `
      import assert from 'node:assert/strict'
      Object.defineProperty(process, 'platform', { value: 'win32' })
      await initializeProcessStorage()
      try { assert.equal(getEchoFlowConfigDir(), ${JSON.stringify(local)}) }
      finally { await releaseProcessStorage() }
    `], { ...env, CLAUDE_CONFIG_DIR: local })
    expect(result).toEqual({ code: 0, stdout: '', stderr: '' })
    expect(readFileSync(join(local, 'settings.json'), 'utf8')).toBe('{"custom":true}')
    expect(readdirSync(roaming)).toEqual(['Cache'])
    expect(readFileSync(join(roaming, 'Cache', 'data_0'), 'utf8')).toBe('cache')
  })

  test('does not adopt a Windows browser profile as headless app data', async () => {
    const { home, env } = fixture()
    const local = join(home, 'Local')
    const roaming = join(home, 'Roaming')
    const profile = join(local, PRODUCT_IDENTITY.storageName)
    const browser = join(roaming, PRODUCT_IDENTITY.legacyDesktopPackageNames[0])
    mkdirSync(profile, { recursive: true })
    mkdirSync(join(browser, 'Local Storage'), { recursive: true })
    writeFileSync(join(browser, 'Local State'), '{}')
    writeFileSync(join(browser, 'Preferences'), '{}')
    writeFileSync(join(profile, 'app.json'), JSON.stringify({
      owner: PRODUCT_IDENTITY.storageName, appId: 'com.echoflow.code.desktop', schemaVersion: 1,
    }))
    const result = await child(['--eval', `
      import assert from 'node:assert/strict'
      import { writeFileSync } from 'node:fs'
      import { discoverHeadlessStorageSources } from './src/services/storageStartup.ts'
      import { resolveStorageBinding } from './src/utils/echoFlowConfigRoot.ts'
      const binding = resolveStorageBinding()
      const browser = ${JSON.stringify(browser)}
      Object.defineProperty(process, 'platform', { value: 'win32' })
      assert.deepEqual(await discoverHeadlessStorageSources(binding), [])
      writeFileSync(${JSON.stringify(join(browser, 'settings.json'))}, '{}')
      assert.deepEqual(await discoverHeadlessStorageSources(binding), [{ directory: browser, markerRoot: browser }])
    `], { ...env, LOCALAPPDATA: local, APPDATA: roaming, CLAUDE_CONFIG_DIR: profile })
    expect(result).toEqual({ code: 0, stdout: '', stderr: '' })
  })

  test.each([PRODUCT_IDENTITY.legacyDesktopPackageNames[0], PRODUCT_IDENTITY.storageName])('admits the server beside v0.7.7 Windows Local and Roaming %s without importing the retained root', async name => {
    const { env } = fixture()
    delete env.CLAUDE_CONFIG_DIR
    const result = await child(['--eval', prelude + `
      import assert from 'node:assert/strict'
      import fs from 'node:fs/promises'
      import { PRODUCT_IDENTITY as product } from './src/utils/productIdentity.generated.ts'
      import { LEGACY_INTERNAL_DIRNAMES } from './src/shared/brandCompatibility.ts'
      import { acquireStorageWriter } from './src/services/storageMigration.ts'
      import { discoverHeadlessStorageSources } from './src/services/storageStartup.ts'
      import { resolveStorageBinding } from './src/utils/echoFlowConfigRoot.ts'
      Object.defineProperty(process, 'platform', { value: 'win32' })
      const local = join(process.env.LOCALAPPDATA, product.storageName)
      const roaming = join(process.env.APPDATA, ${JSON.stringify(name)})
      const marker = JSON.stringify({ owner: product.storageName, appId: 'com.echoflow.code.desktop', schemaVersion: 1, previousVersion: '0.7.7' })
      const sentinel = join(product.configDir, 'previous-version.json')
      async function seed(directory) {
        await fs.mkdir(join(directory, product.configDir), { recursive: true })
        await fs.writeFile(join(directory, 'app.json'), marker)
        await fs.writeFile(join(directory, sentinel), JSON.stringify({ root: directory }))
      }
      await seed(local)
      const shared = join(process.env.HOME, '.claude')
      const legacy = join(shared, LEGACY_INTERNAL_DIRNAMES[0])
      await fs.mkdir(join(legacy, 'diagnostics'), { recursive: true })
      await fs.writeFile(join(legacy, 'diagnostics', 'electron-host.log'), 'saved')
      await fs.writeFile(join(shared, 'appearance-state.json'), '{"isDark":false,"followSystem":true,"background":"#FFFFFF","lightBackground":"#FFFFFF"}')
      await fs.mkdir(join(legacy, 'db'))
      await fs.writeFile(join(legacy, 'db', 'index-v1.sqlite'), 'index')
      await fs.writeFile(join(legacy, 'db', 'search-index-v1.sqlite'), 'search')
      const binding = resolveStorageBinding()
      assert.equal(binding.root, local)
      assert.deepEqual(await discoverHeadlessStorageSources(binding), [])
      await seed(roaming)
      assert.deepEqual(await discoverHeadlessStorageSources(binding), [])
      const third = join(process.env.APPDATA, product.slug)
      await fs.mkdir(third)
      await fs.writeFile(join(third, 'settings.json'), '{}')
      assert.deepEqual(await discoverHeadlessStorageSources(binding), [{ directory: third, markerRoot: third }])
      await fs.rm(third, { recursive: true })
      const desktop = await acquireStorageWriter(binding)
      try {
        process.env.CLAUDE_CONFIG_DIR = local
        await initializeProcessStorage()
        assert.equal(getEchoFlowConfigDir(), local)
        assert.equal((await readdir(join(getEchoFlowInternalDir(), 'migrations', 'writers'))).length, 2)
        await releaseProcessStorage()
        assert.equal(await fs.readFile(join(roaming, 'app.json'), 'utf8'), marker)
        for (const root of [local, roaming]) assert.equal(await fs.readFile(join(root, sentinel), 'utf8'), JSON.stringify({ root }))
        assert.equal(await fs.readFile(join(legacy, 'diagnostics', 'electron-host.log'), 'utf8'), 'saved')
        const snapshot = [
          { directory: legacy, markerRoot: shared, ownership: 'legacy-internal', destination: product.configDir },
          { directory: shared, markerRoot: shared, layout: 'desktop-state' },
        ]
        await fs.mkdir(join(shared, 'projects', 'example'), { recursive: true })
        await fs.writeFile(join(shared, 'projects', 'example', 'session.jsonl'), '{}')
        assert.deepEqual(await discoverHeadlessStorageSources(binding), snapshot)
        await fs.unlink(join(legacy, 'db', 'search-index-v1.sqlite'))
        assert.deepEqual(await discoverHeadlessStorageSources(binding), snapshot)
        await fs.rm(join(shared, 'projects'), { recursive: true })
        await fs.writeFile(join(legacy, 'desktop-ui.json'), '{"schemaVersion":7}')
        assert.deepEqual(await discoverHeadlessStorageSources(binding), snapshot)
        await fs.writeFile(join(roaming, 'data-migration-v1.json'), '{"version":99}')
        await assert.rejects(discoverHeadlessStorageSources(binding), /cold desktop inspection/)
      } finally { await desktop.release() }
    `], env)
    expect(result).toEqual({ code: 0, stdout: '', stderr: '' })
  })

  test('discovers overlapping legacy layouts without treating shared settings or current data as sources', async () => {
    const { root, env } = fixture()
    const result = await child(['--eval', String.raw`
      import assert from 'node:assert/strict'
      import fs from 'node:fs/promises'
      import path from 'node:path'
      import { discoverHeadlessStorageSources } from './src/services/storageStartup.ts'
      import { resolveStorageBinding } from './src/utils/echoFlowConfigRoot.ts'
      const binding = resolveStorageBinding()
      const shared = path.join(process.env.HOME, '.claude')
      const legacy = path.join(shared, 'cc-haha')
      await fs.mkdir(legacy, { recursive: true })
      await fs.mkdir(binding.internalDir, { recursive: true })
      await fs.writeFile(path.join(shared, 'settings.json'), '{}')
      await fs.writeFile(path.join(binding.internalDir, 'current.json'), '{}')
      assert.deepEqual(await discoverHeadlessStorageSources(binding), [])
      await fs.writeFile(path.join(legacy, 'session.json'), '{}')
      await fs.writeFile(path.join(binding.root, '.config.json'), '{}')
      await fs.writeFile(path.join(binding.internalDir, 'scheduled-runs-v1.sqlite-wal'), 'fixture')
      assert.deepEqual(await discoverHeadlessStorageSources(binding), [
        { directory: legacy, markerRoot: shared, ownership: 'legacy-internal', destination: 'echoflow-code' },
        { directory: binding.root, markerRoot: binding.root, layout: 'root-config' },
        { directory: binding.internalDir, markerRoot: binding.root, destination: 'echoflow-code', layout: 'flat-indexes' },
      ])
      const invalidSource = path.join(binding.root, 'cc-haha')
      await fs.writeFile(invalidSource, 'keep original')
      await assert.rejects(discoverHeadlessStorageSources(binding), /non-directory storage source/)
      assert.equal(await fs.readFile(invalidSource, 'utf8'), 'keep original')
      console.log('ok')
    `], env)
    expect(result).toEqual({ code: 0, stdout: 'ok\n', stderr: '' })
    expect(readdirSync(root).sort()).toEqual(['.config.json', 'cc-haha', 'echoflow-code'])
  })

  test('binds once before writers, permits ready co-writers, and releases only once', async () => {
    const { root, env } = fixture()
    const result = await child(['--eval', prelude + `
      await Promise.all([initializeProcessStorage(), initializeProcessStorage()])
      const root = getEchoFlowConfigDir()
      const internalDir = getEchoFlowInternalDir()
      const writers = join(internalDir, 'migrations', 'writers')
      if ((await readdir(writers)).length !== 1) throw new Error('Expected one process lease')
      const { acquireStorageWriter } = await import('./src/services/storageMigration.ts')
      const { resolveStorageBinding } = await import('./src/utils/echoFlowConfigRoot.ts')
      const second = await acquireStorageWriter(resolveStorageBinding())
      if ((await readdir(writers)).length !== 2) throw new Error('Ready writers cannot coexist')
      await second.release()
      process.env.CLAUDE_CONFIG_DIR = join(root, 'other')
      let rejected = false
      try { getEchoFlowConfigDir() } catch { rejected = true }
      if (!rejected) throw new Error('Root switch was accepted')
      process.env.CLAUDE_CONFIG_DIR = root
      await Promise.all([releaseProcessStorage(), releaseProcessStorage()])
      if ((await readdir(writers)).length) throw new Error('Lease leaked')
      console.log(JSON.stringify({ root, internalDir }))
    `], env)
    expect(result.code).toBe(0)
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout)).toEqual({ root, internalDir: join(root, 'echoflow-code') })
    expect(readdirSync(join(root, 'echoflow-code', 'migrations', 'writers'))).toEqual([])
  })

  test('natural process exit releases the lifetime receipt', async () => {
    const { root, env } = fixture()
    const result = await child(['--eval', prelude + 'await initializeProcessStorage()'], env)
    expect(result).toEqual({ code: 0, stdout: '', stderr: '' })
    expect(readdirSync(join(root, 'echoflow-code', 'migrations', 'writers'))).toEqual([])
  })

  async function runPrintShutdown(script: string, exitCode = 0) {
    const { root, env } = fixture()
    const result = await child(['--preload', resolve(repository, 'preload.ts'), '--eval', prelude + `
      const { spyOn } = await import('bun:test')
      const { existsSync, writeFileSync } = await import('node:fs')
      await initializeProcessStorage()
      const writers = join(getEchoFlowInternalDir(), 'migrations', 'writers')
      const [receipt] = await readdir(writers)
      const { setClientType, setIsInteractive } = await import('./src/bootstrap/state.ts')
      const { gracefulShutdown, gracefulShutdownSync } = await import('./src/utils/gracefulShutdown.ts')
      const hooks = await import('./src/utils/hooks.ts')
      const storage = await import('./src/utils/sessionStorage.ts')
      const finish = () => gracefulShutdownSync(0, 'other', { printComplete: true })
      setClientType('sdk-cli')
      setIsInteractive(false)
      process.argv.push('-p')
      ${script}
    `], {
      ...env, DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      TEST_ENABLE_SESSION_PERSISTENCE: '1',
    })
    expect(result.code, result.stderr).toBe(exitCode)
    return { ...result, root, writers: readdirSync(join(root, PRODUCT_IDENTITY.configDir, 'migrations', 'writers')) }
  }

  test('print shutdown drains late transcript bytes exactly once and releases only its own writer', async () => {
    const entry = { type: 'custom-title', sessionId: crypto.randomUUID(), customTitle: '最后字节🧑‍💻' }
    const { root, stdout, writers } = await runPrintShutdown(`
      const { acquireStorageWriter } = await import('./src/services/storageMigration.ts')
      const { resolveStorageBinding } = await import('./src/utils/echoFlowConfigRoot.ts')
      await acquireStorageWriter(resolveStorageBinding())
      console.log((await readdir(writers)).find(name => name !== receipt))
      spyOn(hooks, 'executeSessionEndHooks').mockImplementation(async () => {
        if (!existsSync(join(writers, receipt))) throw new Error('Released before SessionEnd')
        void storage.enqueueSessionEntryAfterPendingForTesting(
          join(getEchoFlowConfigDir(), 'late.jsonl'), ${JSON.stringify(entry)}, 50,
        )
      })
      finish()
      finish()
    `)
    expect(readFileSync(join(root, 'late.jsonl'), 'utf8')).toBe(JSON.stringify(entry) + '\n')
    expect(writers).toEqual([stdout.trim()])
  }, 15_000)

  // Force backpressure even when SessionEnd or an error is the first output.
  const delayWrite = `
    stream.write = (data, callback) => {
      setTimeout(() => stream.emit('drain'), 10)
      setTimeout(() => {
        if (callback && existsSync(join(writers, receipt))) {
          writeFileSync(join(getEchoFlowConfigDir(), 'delivered'), data)
        }
        callback?.()
      }, 50)
      return false
    }
  `

  test('print shutdown waits for the first output queued by SessionEnd', async () => {
    const { root, writers } = await runPrintShutdown(`
      const { writeToStdout } = await import('./src/utils/process.ts')
      const stream = process.stdout
      ${delayWrite}
      spyOn(hooks, 'executeSessionEndHooks').mockImplementation(async () => writeToStdout('末尾\\n'))
      finish()
    `)
    expect(readFileSync(join(root, 'delivered'), 'utf8')).toBe('末尾\n')
    expect(writers).toEqual([])
  }, 15_000)

  test('print shutdown also delivers output created while flushing the transcript', async () => {
    const { root, writers } = await runPrintShutdown(`
      const { writeToStderr } = await import('./src/utils/process.ts')
      const stream = process.stderr
      ${delayWrite}
      const flush = storage.flushSessionStorage
      spyOn(storage, 'flushSessionStorage').mockImplementation(async () => {
        writeToStderr('last diagnostic')
        await flush()
      })
      finish()
    `)
    expect(readFileSync(join(root, 'delivered'), 'utf8')).toBe('last diagnostic')
    expect(writers).toEqual([])
  }, 15_000)

  for (const format of ['text', 'stream-json']) {
    test(`print shutdown drains a ${format} resume error before releasing and exiting with 1`, async () => {
      const { root, writers, stdout, stderr } = await runPrintShutdown(`
        const { __loadInitialMessagesForTests: load } = await import('./src/cli/print.ts')
        const stream = process.${format === 'text' ? 'stderr' : 'stdout'}
        ${delayWrite}
        await load(() => {}, { resume: 'bad-id', outputFormat: '${format}', restoredWorkerState: Promise.resolve(null) })
      `, 1)
      const delivered = readFileSync(join(root, 'delivered'), 'utf8')
      const error = 'Provided value "bad-id" is not a valid UUID'
      if (format === 'stream-json') {
        expect(JSON.parse(delivered)).toMatchObject({ is_error: true, errors: [expect.stringContaining(error)] })
      } else {
        expect(delivered).toContain(error)
      }
      expect({ writers, stdout, stderr }).toEqual({ writers: [], stdout: '', stderr: '' })
    }, 15_000)
  }

  test('print shutdown retains the writer on cleanup failure without losing accepted writes', async () => {
    const { root, writers } = await runPrintShutdown(`
      const { registerCleanup } = await import('./src/utils/cleanupRegistry.ts')
      registerCleanup(async () => {
        void storage.enqueueSessionEntryAfterPendingForTesting(join(getEchoFlowConfigDir(), 'pending.jsonl'), {
          type: 'custom-title', sessionId: crypto.randomUUID(), customTitle: 'accepted',
        }, 50)
        throw new Error('cleanup failed')
      })
      finish()
    `)
    expect(writers).toHaveLength(1)
    expect(JSON.parse(readFileSync(join(root, 'pending.jsonl'), 'utf8')).customTitle).toBe('accepted')
  }, 15_000)

  test('print shutdown reports a failed final transcript drain and retains the writer', async () => {
    const { writers, stderr } = await runPrintShutdown(`
      spyOn(storage, 'flushSessionStorage').mockRejectedValue(new Error('final write failed'))
      finish()
    `)
    expect(stderr).toContain('final write failed')
    expect(writers).toHaveLength(1)
  }, 15_000)

  test('print shutdown retains the writer on cleanup timeout', async () => {
    const { writers } = await runPrintShutdown(`
      const cleanup = await import('./src/utils/cleanupRegistry.ts')
      spyOn(cleanup, 'getCleanupTimeoutMs').mockReturnValue(30)
      cleanup.registerCleanup(() => new Promise(() => {}))
      finish()
    `)
    expect(writers).toHaveLength(1)
  }, 15_000)

  test('print shutdown leaves a replaced writer receipt intact and reports the failure', async () => {
    const { root, writers, stderr } = await runPrintShutdown(`
      const { renameSync } = await import('node:fs')
      const replacement = join(getEchoFlowConfigDir(), 'replacement')
      writeFileSync(replacement, 'foreign')
      renameSync(replacement, join(writers, receipt))
      finish()
    `)
    expect(stderr).toContain('[Storage]')
    expect(writers).toHaveLength(1)
    expect(readFileSync(join(root, PRODUCT_IDENTITY.configDir, 'migrations', 'writers', writers[0]!), 'utf8')).toBe('foreign')
  }, 15_000)

  for (const exit of ['finish()', 'void gracefulShutdown(0)']) {
    test(`print shutdown retains the writer when SessionEnd stalls with no handles during ${exit}`, async () => {
      const { writers } = await runPrintShutdown(`
        spyOn(hooks, 'executeSessionEndHooks').mockImplementation(() => new Promise(() => {}))
        ${exit}
      `)
      expect(writers).toHaveLength(1)
    }, 15_000)
  }

  test('print shutdown requested during an active query cannot release its writer', async () => {
    const { writers } = await runPrintShutdown('gracefulShutdownSync(1)', 1)
    expect(writers).toHaveLength(1)
  }, 15_000)

  test('refuses to create a root when the location file has been truncated', async () => {
    const { home, root, env } = fixture()
    const location = join(home, '.echoflow-storage')
    mkdirSync(location)
    writeFileSync(join(location, 'active-root.sqlite'), '')
    const result = await child(['--eval', prelude + 'await initializeProcessStorage()'], env)
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('Invalid active storage location')
    expect(existsSync(root)).toBe(false)
  })

  test('does not adopt a nonempty unowned root', async () => {
    const { root, env } = fixture()
    mkdirSync(root)
    writeFileSync(join(root, 'unrelated.json'), '{"owner":"someone else"}')
    const result = await child(['--eval', prelude + 'await initializeProcessStorage()'], env)
    expect(result.code).not.toBe(0)
    expect(existsSync(join(root, 'app.json'))).toBe(false)
    expect(readFileSync(join(root, 'unrelated.json'), 'utf8')).toBe('{"owner":"someone else"}')
  })

  test('adapter drain keeps the receipt until pending writes complete', async () => {
    const { root, env } = fixture()
    const result = await child(['--eval', prelude + `
      await initializeProcessStorage()
      const { adapterMigrationLifecycle, quiesceAdapterProcess } = await import('./adapters/common/migration-lifecycle.ts')
      let finish
      adapterMigrationLifecycle.track(new Promise(resolve => { finish = resolve }))
      let entered
      const closing = new Promise(resolve => { entered = resolve })
      adapterMigrationLifecycle.registerShutdown(() => { entered() })
      const drain = quiesceAdapterProcess()
      await closing
      const writers = join(getEchoFlowInternalDir(), 'migrations', 'writers')
      if ((await readdir(writers)).length !== 1) throw new Error('Released before write drain')
      finish()
      await drain
      if ((await readdir(writers)).length) throw new Error('Lease not released after drain')
    `], env)
    expect(result).toEqual({ code: 0, stdout: '', stderr: '' })
    expect(readdirSync(join(root, 'echoflow-code', 'migrations', 'writers'))).toEqual([])
  })

  const entrypoints = [
    ['src/entrypoints/cli.tsx'],
    ['src/localRecoveryCli.ts', 'run'],
    ['src/server/index.ts'],
    ...['telegram', 'feishu', 'wechat', 'dingtalk', 'whatsapp', 'qq', 'wecom', 'slack'].map(platform => [`adapters/${platform}/index.ts`]),
  ]
  for (const args of entrypoints) {
    test(`${args[0]} blocks migration before loading business writers`, async () => {
      const { root, env } = fixture()
      const legacy = join(root, 'cc-haha')
      mkdirSync(legacy, { recursive: true })
      writeFileSync(join(legacy, 'settings.json'), '{"fixture":true}')
      const result = await child(args, env)
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('Unproven or future storage ownership')
      expect(readdirSync(root)).toEqual(['cc-haha'])
      expect(readFileSync(join(legacy, 'settings.json'), 'utf8')).toBe('{"fixture":true}')
    })
  }
})
