import { feature } from 'bun:bundle'
import { expect, spyOn, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../../scripts/pr/test-environment.js'

const mode = process.env.LOG_CACHE_DELETION_FIXTURE
if (!mode) {
  test('external builds omit the cache deletion fields from query, compaction and telemetry', async () => {
    const entrypoints = ['../../query.ts', '../compact/microCompact.ts', 'logging.ts']
      .map(file => join(import.meta.dir, file))
    const build = await Bun.build({
      entrypoints, target: 'bun', external: ['*'], minify: true, features: ['TRANSCRIPT_CLASSIFIER'],
    })
    expect(build.outputs).toHaveLength(entrypoints.length)
    for (const output of build.outputs) {
      const code = await output.text()
      expect(code.includes('cache_deleted_input_tokens')).toBe(false)
      expect(code.includes('cacheDeletedInputTokens')).toBe(false)
    }
  })

  test.each(['enabled', 'disabled'])('cache deletion telemetry (%s)', scenario => {
    const home = mkdtempSync(join(tmpdir(), 'log-cache-deletion-'))
    try {
      const child = Bun.spawnSync([
        process.execPath, '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
        ...(scenario === 'enabled' ? ['--feature=CACHED_MICROCOMPACT'] : []),
        '--no-env-file', 'test', '--max-concurrency=1', '--timeout=20000',
        '--preload', join(import.meta.dir, '../../../preload.ts'), import.meta.path,
      ], {
        cwd: home,
        env: createSandboxedTestEnvironment(home, {
          PATH: process.env.PATH ?? '', LOG_CACHE_DELETION_FIXTURE: scenario,
          ANTHROPIC_API_KEY: 'offline-log-fixture', CLAUDE_CODE_SIMPLE: '1',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
        }),
        timeout: 15_000,
      })
      expect(child.exitCode, child.stderr.toString() + child.stdout.toString()).toBe(0)
    } finally {
      removeTestSandbox(home, 'log-cache-deletion')
    }
  }, 20_000)
} else {
  const analytics = await import('../analytics/index.js')
  const { EMPTY_USAGE, logAPISuccessAndDuration } = await import('./logging.js')

  test('API successes report only validated positive deletion counts', () => {
    expect(feature('CACHED_MICROCOMPACT') ? 'enabled' : 'disabled').toBe(mode)
    using logged = spyOn(analytics, 'logEvent').mockImplementation(() => {})
    const counts = [9, 0, undefined, '9', Infinity, -1, 2.5, Number.MAX_SAFE_INTEGER + 1]
    for (const count of counts) {
      const usage = count === undefined ? EMPTY_USAGE : { ...EMPTY_USAGE, cache_deleted_input_tokens: count }
      const start = Date.now()
      logAPISuccessAndDuration({
        model: 'fixture', preNormalizedModel: 'fixture', usage,
        start, startIncludingRetries: start, ttftMs: null, attempt: 1,
        messageCount: 1, messageTokens: 7, requestId: null, stopReason: 'end_turn',
        didFallBackToNonStreaming: false, querySource: 'insights', costUSD: 0,
      })
    }
    const events = logged.mock.calls.filter(([name]) => name === 'tengu_api_success')
    expect(events).toHaveLength(counts.length)
    const reported = events.flatMap(([, data]) =>
      'cacheDeletedInputTokens' in data ? [data.cacheDeletedInputTokens] : [],
    )
    expect(reported).toEqual(mode === 'enabled' ? [9] : [])
  })
}
