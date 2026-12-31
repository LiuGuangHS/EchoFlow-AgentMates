import { expect, mock, test } from 'bun:test'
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
        'test', '--isolate', '--preload', './preload.ts', import.meta.path,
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
