import { expect, mock, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../scripts/pr/test-environment.js'

test('npm cleanup keeps malformed entries and only expires old or excess package versions', async () => {
  if (!process.env.NPM_CLEANUP_FIXTURE) {
    const home = mkdtempSync(join(tmpdir(), 'npm-cleanup-'))
    try {
      const child = Bun.spawnSync([
        process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
        'test', '--isolate', '--preload', './preload.ts',
        '--max-concurrency=1', '--timeout=20000', import.meta.path,
      ], {
        cwd: join(import.meta.dir, '../..'),
        env: createSandboxedTestEnvironment(home, { NPM_CLEANUP_FIXTURE: home }),
        timeout: 12_000,
      })
      expect(child.exitCode, child.stderr.toString()).toBe(0)
    } finally {
      removeTestSandbox(home, 'npm-cleanup')
    }
    return
  }

  const home = process.env.NPM_CLEANUP_FIXTURE
  expect(homedir()).toBe(home)
  const config = join(home, '.claude')
  mkdirSync(config, { recursive: true })
  const prefix = 'pacote:tarball:@anthropic-ai/claude-test@'
  const now = Date.now()
  const stream = mock(async function* () {
    yield { key: prefix + 'unknown', time: '0' }
    yield { key: 'unrelated', time: 1 }
    yield { key: 'other:prefix:@anthropic-ai/claude-test@bad', time: 1 }
    yield { key: 'pacote:tarball:@anthropic-ai/claude-test', time: 1 }
    yield { key: 'pacote:tarball:@anthropic-ai/claude-test@', time: 1 }
    yield { key: prefix + 'negative', time: -1 }
    yield { key: prefix + 'invalid', time: NaN }
    yield { key: prefix + 'later', time: Number.MAX_SAFE_INTEGER }
    yield { key: prefix + 'instead', time: null }
    yield null
    yield { key: prefix + '0', time: 1 }
    for (let i = 1; i <= 6; i++) yield { key: prefix + i, time: now - i }
    yield { key: 'pacote:tarball:@anthropic-ai/claude-another@1', time: now }
    yield { key: 'make-fetch-happen:request-cache:https://registry.npmjs.org/@anthropic-ai/claude-test/-/claude-test-1.0.0.tgz', time: 1 }
    yield {}
  })
  const removed: string[] = []
  mock.module('cacache', () => ({
    ls: { stream },
    rm: { entry: async (_cache: string, key: string) => { removed.push(key) } },
  }))
  const { cleanupNpmCacheForAnthropicPackages } = await import('./cleanup.js')
  await cleanupNpmCacheForAnthropicPackages()
  await cleanupNpmCacheForAnthropicPackages()
  expect(removed.sort()).toEqual([
    'make-fetch-happen:request-cache:https://registry.npmjs.org/@anthropic-ai/claude-test/-/claude-test-1.0.0.tgz',
    prefix + '0',
    prefix + '6',
  ])
  expect(stream).toHaveBeenCalledTimes(1)
  expect(stream).toHaveBeenCalledWith(join(home, '.npm', '_cacache'))
  expect(existsSync(join(config, '.npm-cache-cleanup.lock'))).toBe(false)
}, 15_000)

if (!process.env.NPM_CLEANUP_FIXTURE) {
  test.serial('npm cleanup retries a failed scan and retains five recent versions per registry', async () => {
    const home = mkdtempSync(join(tmpdir(), 'npm-cache-scan-'))
    const saved = { ...process.env }
    try {
      const env = createSandboxedTestEnvironment(home, { CLAUDE_CODE_SIMPLE: '1' })
      for (const key of Object.keys(process.env)) delete process.env[key]
      Object.assign(process.env, env)
      // Bun caches the startup home even when HOME changes.
      using homeDir = spyOn(await import('node:os'), 'homedir').mockReturnValue(home)
      const config = join(home, '.claude')
      mkdirSync(config, { recursive: true })
      const marker = join(config, '.npm-cache-cleanup')
      const cache = join(home, '.npm', '_cacache')
      const { getClaudeConfigHomeDir } = await import('./envUtils.js')
      expect(getClaudeConfigHomeDir()).toBe(config)
      expect(homedir()).toBe(home)

      const { cleanupNpmCacheForAnthropicPackages } = await import('./cleanup.js')
      const analytics = await import('../services/analytics/index.js')
      const log = await import('./log.js')
      const lockfile = await import('./lockfile.js')
      // The child exercises proper-lockfile, which installs process-wide signal handlers.
      using lock = spyOn(lockfile, 'lock')
        .mockResolvedValue(async () => {})
        .mockRejectedValueOnce(new Error('lock held'))
      using unlock = spyOn(lockfile, 'unlock').mockResolvedValue(undefined)
      using events = spyOn(analytics, 'logEvent').mockImplementation(() => {})
      using errors = spyOn(log, 'logError').mockImplementation(() => {})
      const now = Date.now()
      using clock = spyOn(Date, 'now').mockReturnValue(now)
      const cutoff = now - 86_400_000
      const tarball = 'pacote:tarball:@anthropic-ai/claude-test@'
      const registry = (host: string, version: number) =>
        `make-fetch-happen:request-cache:https://${host}/@anthropic-ai/claude-test/-/claude-test-1.0.${version}.tgz`
      const failure = new Error('incomplete cache index')
      let interrupted = true
      const stream = mock(async function* (_cache: string) {
        yield { key: tarball + 'old', time: cutoff - 1 }
        if (interrupted) throw failure
        yield { key: tarball + 'boundary', time: cutoff }
        yield { key: tarball + 'bad-time', time: '1' }
        yield { key: tarball + 'future', time: now + 1 }
        yield { key: registry('one.invalid', 0) + '?other', time: 1 }
        yield { key: 42, time: 1 }
        yield null
        for (const version of [3, 0, 5, 1, 4, 2]) {
          yield { key: registry('one.invalid', version), time: now - version }
        }
        yield { key: registry('two.invalid', 5), time: now - 6 }
      })
      const remove = mock(async (_cache: string, _key: string) => {})
      mock.module('cacache', () => ({ ls: { stream }, rm: { entry: remove } }))

      await cleanupNpmCacheForAnthropicPackages()
      expect(stream).not.toHaveBeenCalled()
      expect(unlock).not.toHaveBeenCalled()

      await cleanupNpmCacheForAnthropicPackages()
      expect(errors).toHaveBeenCalledWith(failure)
      expect(remove).not.toHaveBeenCalled()
      expect(existsSync(marker)).toBe(false)
      expect(unlock).toHaveBeenCalledTimes(1)
      expect(unlock).toHaveBeenCalledWith(marker, { realpath: false })

      interrupted = false
      await cleanupNpmCacheForAnthropicPackages()
      await cleanupNpmCacheForAnthropicPackages()
      expect(lock).toHaveBeenCalledTimes(3)
      expect(unlock).toHaveBeenCalledTimes(2)
      expect(stream.mock.calls).toEqual([[cache], [cache]])
      expect(remove).toHaveBeenCalledTimes(2)
      expect(remove).toHaveBeenCalledWith(cache, tarball + 'old')
      expect(remove).toHaveBeenCalledWith(cache, registry('one.invalid', 5))
      expect(events).toHaveBeenCalledWith(
        'tengu_npm_cache_cleanup',
        expect.objectContaining({ success: true, entriesRemoved: 2 }),
      )
      expect(existsSync(marker)).toBe(true)
    } finally {
      for (const key of Object.keys(process.env)) delete process.env[key]
      Object.assign(process.env, saved)
      removeTestSandbox(home, 'npm-cache-scan')
    }
  })
}
