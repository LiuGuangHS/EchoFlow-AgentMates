import { describe, expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, fstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  buildAdaptersCoverageCommand,
  buildRootCoverageCommand,
  collectServerTestFiles,
  CHANGED_LINE_SCOPES,
  evaluateChangedLineCoverage,
  evaluateThresholds,
  evaluateRootCoverage,
  parseBunStartedTestFileCount,
  hasUsableCoverageSummary,
  hasUsableLcov,
  parseBunTestFileCount,
  parseChangedLinesFromDiff,
  parseLcov,
  prefixRelativeLcovSourcePaths,
  removeSandboxHome,
  runCommand,
  runCoverageGate,
} from './coverage'

// The coverage runner only spawns children with both streams bound to file descriptors.
const coverageRuntime: {
  spawn(command: string[], options: {
    cwd: string
    env: Record<string, string>
    stdout: number
    stderr: number
  }): Pick<Bun.Subprocess, 'exited' | 'signalCode'>
} = Bun

describe('coverage gate helpers', () => {
  test('collects isolated root coverage with the transcript classifier and an explicit target-root preload', () => {
    const root = join(tmpdir(), 'agentmates-coverage-command-fixture')
    expect(buildRootCoverageCommand('/tmp/coverage', ['src/example.test.ts'], root)).toEqual([
      'bun',
      '--no-env-file',
      '--feature=TRANSCRIPT_CLASSIFIER',
      'test',
      '--isolate',
      '--preload',
      resolve(root, 'preload.ts'),
      '--timeout=20000',
      '--coverage',
      '--coverage-reporter=lcov',
      '--coverage-reporter=text',
      '--coverage-dir',
      '/tmp/coverage/root-server',
      './src/example.test.ts',
    ])
  })

  test('collects isolated adapters coverage with the existing reporters and output directory', () => {
    expect(buildAdaptersCoverageCommand('/tmp/coverage')).toEqual([
      'bun',
      '--no-env-file',
      'test',
      '--isolate',
      '--coverage',
      '--coverage-reporter=lcov',
      '--coverage-reporter=text',
      '--coverage-dir',
      '/tmp/coverage/adapters',
    ])
  })

  test('parses lcov totals into percentages', () => {
    const summary = parseLcov([
      'TN:',
      'SF:src/a.ts',
      'FNF:4',
      'FNH:3',
      'BRF:10',
      'BRH:7',
      'LF:20',
      'LH:18',
      'end_of_record',
      'SF:src/b.ts',
      'FNF:1',
      'FNH:1',
      'LF:10',
      'LH:5',
      'end_of_record',
    ].join('\n'))

    expect(summary.lines.pct).toBe(76.67)
    expect(summary.functions.pct).toBe(80)
    expect(summary.branches.pct).toBe(70)
  })

  test('filters lcov records to an explicit source scope', () => {
    const summary = parseLcov([
      'TN:',
      'SF:/repo/src/server/routes.ts',
      'LF:10',
      'LH:8',
      'FNF:2',
      'FNH:2',
      'end_of_record',
      'SF:/repo/desktop/src-tauri/target/generated.js',
      'LF:100',
      'LH:0',
      'FNF:10',
      'FNH:0',
      'end_of_record',
    ].join('\n'), {
      rootDir: '/repo',
      scope: {
        id: 'server-api',
        title: 'Server/API',
        includePrefixes: ['src/server/'],
      },
    })

    expect(summary.lines.pct).toBe(80)
    expect(summary.functions.pct).toBe(100)
  })

  test('fails closed when lcov has no source-file records', () => {
    expect(hasUsableLcov('')).toBe(false)
    expect(hasUsableLcov('TN:\nend_of_record\n')).toBe(false)
    expect(hasUsableLcov('SF:src/server/empty.ts\nend_of_record\n')).toBe(false)
    expect(hasUsableLcov([
      'SF:src/server/routes.ts',
      'DA:1,1',
      'LF:1',
      'LH:1',
      'end_of_record',
    ].join('\n'))).toBe(true)
  })

  test('normalizes Windows lcov source paths into repository-relative scope paths', () => {
    const summary = parseLcov([
      'SF:C:\\repo\\src\\server\\routes.ts',
      'DA:1,1',
      'DA:2,0',
      'LF:2',
      'LH:1',
      'end_of_record',
    ].join('\n'), {
      rootDir: 'C:\\repo',
      scope: {
        id: 'server-api',
        title: 'Server/API',
        includePrefixes: ['src/server/'],
      },
    })

    expect(summary.lines.pct).toBe(50)
  })

  test('requires Bun coverage to report every discovered test file', () => {
    expect(parseBunTestFileCount('Ran 1605 tests across 141 files. [187.20s]')).toBe(141)
    expect(parseBunTestFileCount('Ran 1 test across 1 file. [10.00ms]')).toBe(1)
    expect(parseBunTestFileCount('process terminated before summary')).toBeNull()
  })

  test('uses the final runner summary even when a failed test prints its child summary', () => {
    const nested = 'Ran 1 test across 1 file. [5.59s]\n\nExpected: 0\nReceived: 1\n(fail) parent test'
    expect(parseBunTestFileCount(`${nested}\nRan 13052 tests across 1061 files. [1885.58s]\n`)).toBe(1061)
    expect(parseBunTestFileCount(nested)).toBeNull()
    expect(parseBunTestFileCount(`${nested}\nRan 3 tests across 2 files.\r\n`)).toBe(2)
  })

  test('rejects an empty root selection before Bun can run an unfiltered suite', () => {
    expect(() => buildRootCoverageCommand('/tmp/coverage', [])).toThrow('No runnable root tests')
    const result = evaluateRootCoverage('Ran 0 tests across 0 files.', 0, 'SF:src/utils/a.ts\nDA:1,1\nLF:1\nLH:1\nend_of_record')
    expect(result.available).toBe(false)
  })

  test('keeps started CI file groups separate from final summary counts', () => {
    const output = [
      '::group::src/server/a.test.ts:',
      '(pass) first test',
      '::endgroup::',
      '::group::src\\server\\a.test.ts:',
      '::endgroup::',
      '::group::src/utils/b.test.tsx:',
      '(fail) second test',
      '::group::Coverage report:',
      '::group::src/not-a-test.ts:',
    ].join('\r\n')

    expect(parseBunTestFileCount(output)).toBeNull()
    expect(parseBunStartedTestFileCount(output)).toBe(2)
    expect(parseBunTestFileCount(`${output}\nRan 10 tests across 3 files.`)).toBe(3)
  })

  test('keeps missing and partial CI discovery fail-closed', () => {
    expect(parseBunTestFileCount('::group::Coverage report:\n::endgroup::')).toBeNull()
    expect(parseBunTestFileCount('diagnostic ::group::src/a.test.ts:\n')).toBeNull()
    const output = '::group::src/a.test.ts:\n::endgroup::\n'
    expect(parseBunTestFileCount(output)).toBeNull()
    expect(parseBunStartedTestFileCount(output)).toBe(1)
    expect(hasUsableLcov('')).toBe(false)
  })

  test('reports missing final summary as unknown with started progress, never zero completed', () => {
    const result = evaluateRootCoverage('src/a.test.ts:\n::group::src/b.test.ts:\n', 3, '')
    expect(result.available).toBe(false)
    expect(result.error).toContain('unknown/3')
    expect(result.error).toContain('started 2/3')
    expect(result.completedFiles).toBeNull()
  })

  test.each([
    ['Ran 0 tests across 0 files.', '', false, '0/2'],
    ['Ran 1 test across 1 file.', 'SF:src/server/a.ts\nLF:1\nLH:1\nend_of_record', false, '1/2'],
    ['::group::src/a.test.ts:\n::group::src/b.test.ts:', 'SF:src/server/a.ts\nLF:1\nLH:1\nend_of_record', false, 'unknown/2'],
    ['Ran 2 tests across 2 files.', '', false, 'no usable LCOV'],
    ['Ran 2 tests across 2 files.', 'SF:src/server/a.ts\nLF:1\nLH:1\nend_of_record', true, undefined],
  ])('requires final summary and usable LCOV: %s', (output, lcov, available, error) => {
    const result = evaluateRootCoverage(output, 2, lcov)
    expect(result.available).toBe(available)
    if (error) expect(result.error).toContain(error)
    else expect(result.error).toBeUndefined()
  })

  test('requires measurable LCOV records in the requested scope', () => {
    const result = evaluateRootCoverage('Ran 2 tests across 2 files.', 2,
      'SF:src/utils/a.ts\nLF:1\nLH:1\nend_of_record', {
        scope: { id: 'server-api', title: 'Server/API', includePrefixes: ['src/server/'] },
      })
    expect(result.available).toBe(false)
    expect(result.error).toContain('no LCOV records for server-api')
  })

  test.each([
    [{ exitCode: 0, signalCode: 'SIGTERM' as const }, 'signal SIGTERM'],
    [{ exitCode: 0, signalCode: 15 }, 'signal 15'],
    [{ exitCode: null, signalCode: null, error: 'spawn fixture failed' }, 'spawn fixture failed'],
    [{ exitCode: null, signalCode: null }, 'unknown exit'],
  ])('never admits abnormal termination with complete LCOV: %j', (process, error) => {
    const result = evaluateRootCoverage('Ran 1 test across 1 file.', 1,
      'SF:src/server/a.ts\nDA:1,1\nLF:1\nLH:1\nend_of_record', { process })
    expect(result.available).toBe(false)
    expect(result.lcovAvailable).toBe(true)
    expect(result.error).toContain(error)
  })

  test('retains the existing assertion-exit exception while distinguishing LCOV availability', () => {
    const result = evaluateRootCoverage('Ran 1 test across 1 file.', 1,
      'SF:src/server/a.ts\nDA:1,1\nLF:1\nLH:1\nend_of_record',
      { process: { exitCode: 7, signalCode: null } })
    expect(result.available).toBe(true)
    expect(result.lcovAvailable).toBe(true)
  })

  test('rejects empty aggregate coverage summaries', () => {
    expect(hasUsableCoverageSummary({
      lines: { total: 0, covered: 0, pct: 100 },
      functions: { total: 0, covered: 0, pct: 100 },
      branches: { total: 0, covered: 0, pct: 100 },
      statements: { total: 0, covered: 0, pct: 100 },
    })).toBe(false)
  })

  test('prefixes package-relative lcov source paths for changed-line coverage', () => {
    const lcov = prefixRelativeLcovSourcePaths([
      'TN:',
      'SF:src/stores/updateStore.ts',
      'LF:1',
      'LH:1',
      'end_of_record',
      'SF:/repo/desktop/src/main.tsx',
      'LF:1',
      'LH:0',
      'end_of_record',
      'SF:desktop/src/App.tsx',
      'LF:1',
      'LH:1',
      'end_of_record',
    ].join('\n'), 'desktop')

    expect(lcov).toContain('SF:desktop/src/stores/updateStore.ts')
    expect(lcov).toContain('SF:/repo/desktop/src/main.tsx')
    expect(lcov).toContain('SF:desktop/src/App.tsx')
  })

  test('evaluates changed executable line coverage', () => {
    const changedLines = parseChangedLinesFromDiff([
      'diff --git a/src/server/routes.ts b/src/server/routes.ts',
      '--- a/src/server/routes.ts',
      '+++ b/src/server/routes.ts',
      '@@ -10,0 +11,2 @@',
      '+const covered = true',
      '+const uncovered = false',
    ].join('\n'))

    const failures = evaluateChangedLineCoverage(
      changedLines,
      new Map([
        ['src/server/routes.ts', {
          suiteId: 'server-api',
          executableLines: new Set([11, 12]),
          coveredLines: new Set([11]),
        }],
      ]),
      [{
        id: 'server-api',
        title: 'Server/API',
        includePrefixes: ['src/server/'],
      }],
      90,
    ).failures

    expect(failures).toEqual(['changed-lines: coverage 50% is below minimum 90%'])
  })

  test('counts prefix increments as additions without shifting subsequent lines or changing files', () => {
    const changes = parseChangedLinesFromDiff([
      '--- a/src/utils/count.ts',
      '+++ b/src/utils/count.ts',
      '@@ -7,2 +7,4 @@',
      ' let count = 0',
      '-count++',
      '\\ No newline at end of file',
      '+++count',
      '+++ count',
      '+return count',
      '@@ -20,0 +23 @@',
      '+done()',
      '--- a/src/utils/old.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-removed()',
      '--- /dev/null',
      '+++ b/src/utils/new.ts',
      '@@ -0,0 +1 @@',
      '+++other',
    ].join('\r\n'))

    expect(changes).toEqual(new Map([
      ['src/utils/count.ts', new Set([8, 9, 10, 23])],
      ['src/utils/new.ts', new Set([1])],
    ]))
  })

  test('matches Git-quoted UTF-8 filenames to LCOV source paths', () => {
    const changed = parseChangedLinesFromDiff([
      '--- /dev/null',
      '+++ "b/src/utils/\\350\\256\\241\\346\\225\\260.ts"',
      '@@ -0,0 +1 @@',
      '+++count',
    ].join('\n'))
    expect(changed).toEqual(new Map([['src/utils/计数.ts', new Set([1])]]))
  })

  test('counts missing files and files without LCOV line records even alongside covered files', () => {
    const changes = new Map([
      ['src/utils/missing.ts', new Set([2])],
      ['src/utils/summary.ts', new Set([1, 2])],
      ['src/utils/measured.ts', new Set([3, 4])],
    ])
    const coverage = new Map([
      ['src/utils/summary.ts', { suiteId: 'agent-utils', executableLines: new Set<number>(), coveredLines: new Set<number>() }],
      ['src/utils/measured.ts', { suiteId: 'agent-utils', executableLines: new Set([3]), coveredLines: new Set([3]) }],
    ])
    const result = evaluateChangedLineCoverage(changes, coverage, CHANGED_LINE_SCOPES, 90)

    expect(result).toMatchObject({ covered: 1, total: 4, pct: 25 })
    expect(result.files).toMatchObject([
      { file: 'src/utils/measured.ts', total: 1, covered: 1 },
      { file: 'src/utils/missing.ts', total: 1, covered: 0, reason: 'no coverage data for changed source file' },
      { file: 'src/utils/summary.ts', total: 2, covered: 0, reason: 'no line records for changed source file' },
    ])
    expect(result.failures).toEqual([
      'changed-lines: coverage 25% is below minimum 90%',
      'changed-lines: src/utils/missing.ts: no coverage data for changed source file',
      'changed-lines: src/utils/summary.ts: no line records for changed source file',
    ])
  })

  test('a high aggregate cannot hide missing line data or a wholly uncovered file', () => {
    const covered = new Set(Array.from({ length: 100 }, (_, i) => i + 1))
    const changes = new Map([
      ['src/utils/high.ts', covered],
      ['src/utils/missing.ts', new Set([1])],
      ['src/utils/unhit.ts', new Set([1])],
      ['src/utils/partial.ts', new Set([1, 2])],
    ])
    const coverage = new Map([
      ['src/utils/high.ts', { suiteId: 'agent-utils', executableLines: covered, coveredLines: covered }],
      ['src/utils/unhit.ts', { suiteId: 'agent-utils', executableLines: new Set([1]), coveredLines: new Set<number>() }],
      ['src/utils/partial.ts', { suiteId: 'agent-utils', executableLines: new Set([1, 2]), coveredLines: new Set([1]) }],
    ])
    const result = evaluateChangedLineCoverage(changes, coverage, CHANGED_LINE_SCOPES, 90)
    expect(result.pct).toBeGreaterThan(90)
    expect(result.failures).toEqual([
      'changed-lines: src/utils/missing.ts: no coverage data for changed source file',
      'changed-lines: src/utils/unhit.ts: no changed executable lines covered',
    ])
  })

  test('excludes tests, declarations and fixtures from missing production files', () => {
    const changes = new Map([
      ['src/utils/count.test.mjs', new Set([1])],
      ['src/utils/count.mjs', new Set([1])],
      ['src/tools/count.d.ts', new Set([1])],
      ['desktop/src/__fixtures__/count.ts', new Set([1])],
    ])
    const result = evaluateChangedLineCoverage(changes, new Map(), CHANGED_LINE_SCOPES, 90)
    expect(result.files.map(file => file.file)).toEqual(['src/utils/count.mjs'])
    expect(result.total).toBe(1)
    expect(result.pct).toBe(0)
  })

  test('reports no percentage for an empty or entirely unmeasured changed-line denominator', () => {
    const file = 'src/utils/changed.ts'
    const changes = new Map([[file, new Set([2])]])
    const coverage = new Map([[file, { suiteId: 'agent-utils', executableLines: new Set([1]), coveredLines: new Set([1]) }]])
    const unavailable = new Map([['agent-utils', 'suite failed']])
    for (const result of [
      evaluateChangedLineCoverage(new Map(), coverage, CHANGED_LINE_SCOPES, 90),
      evaluateChangedLineCoverage(changes, coverage, CHANGED_LINE_SCOPES, 90),
      evaluateChangedLineCoverage(changes, new Map(), CHANGED_LINE_SCOPES, 90, unavailable),
    ]) {
      expect(result).toMatchObject({ total: 0, covered: 0, pct: null, failures: [] })
    }
    const stale = evaluateChangedLineCoverage(changes, coverage, CHANGED_LINE_SCOPES, 90, unavailable)
    expect(stale.unmeasured).toBe(1)
  })

  test('excludes non-instrumented desktop styles from changed-line coverage', () => {
    const changedLines = parseChangedLinesFromDiff([
      'diff --git a/desktop/src/theme/globals.css b/desktop/src/theme/globals.css',
      '--- a/desktop/src/theme/globals.css',
      '+++ b/desktop/src/theme/globals.css',
      '@@ -10,0 +11,3 @@',
      '+.sidebar {',
      '+  color: var(--color-text-primary);',
      '+}',
      'diff --git a/desktop/src/main.tsx b/desktop/src/main.tsx',
      '--- a/desktop/src/main.tsx',
      '+++ b/desktop/src/main.tsx',
      '@@ -20,0 +21,1 @@',
      '+bootstrapDesktopApp()',
    ].join('\n'))

    const result = evaluateChangedLineCoverage(
      changedLines,
      new Map([
        ['desktop/src/main.tsx', {
          suiteId: 'desktop',
          executableLines: new Set([21]),
          coveredLines: new Set([21]),
        }],
      ]),
      [{
        id: 'desktop',
        title: 'Desktop',
        includePrefixes: ['desktop/src/'],
        excludeSuffixes: ['.css'],
      }],
      90,
    )

    expect(result.files).toEqual([{
      file: 'desktop/src/main.tsx',
      suiteId: 'desktop',
      covered: 1,
      total: 1,
      pct: 100,
    }])
    expect(result.failures).toEqual([])
  })

  test('excludes repository guidance from changed-line coverage', () => {
    const changedLines = parseChangedLinesFromDiff([
      'diff --git a/adapters/AGENTS.md b/adapters/AGENTS.md',
      '--- /dev/null',
      '+++ b/adapters/AGENTS.md',
      '@@ -0,0 +1,2 @@',
      '+# Adapter Instructions',
      '+Use deterministic tests.',
    ].join('\n'))

    const result = evaluateChangedLineCoverage(
      changedLines,
      new Map(),
      [{
        id: 'adapters',
        title: 'IM adapters',
        includePrefixes: ['adapters/'],
      }],
      90,
    )

    expect(result.files).toEqual([])
    expect(result.total).toBe(0)
    expect(result.failures).toEqual([])
  })

  test('enforces changed-line coverage for root runtime outside server, tools, and utils', () => {
    const changedLines = parseChangedLinesFromDiff([
      'diff --git a/src/services/api/client.ts b/src/services/api/client.ts',
      '--- a/src/services/api/client.ts',
      '+++ b/src/services/api/client.ts',
      '@@ -1,0 +1,2 @@',
      '+export const first = true',
      '+export const second = true',
    ].join('\n'))
    const coverageByFile = new Map([
      ['src/services/api/client.ts', {
        suiteId: 'root-runtime',
        executableLines: new Set([1, 2]),
        coveredLines: new Set([1]),
      }],
    ])

    const result = evaluateChangedLineCoverage(
      changedLines,
      coverageByFile,
      [{
        id: 'root-runtime',
        title: 'Root runtime',
        includePrefixes: ['src/'],
      }],
      90,
    )

    expect(result.total).toBe(2)
    expect(result.pct).toBe(50)
    expect(result.failures).toEqual([
      'changed-lines: coverage 50% is below minimum 90%',
    ])
  })

  test('never counts test fixtures in __fixtures__ as production lines', () => {
    const changedLines = parseChangedLinesFromDiff([
      'diff --git a/src/server/services/__fixtures__/team-worker-cli.ts b/src/server/services/__fixtures__/team-worker-cli.ts',
      '--- a/src/server/services/__fixtures__/team-worker-cli.ts',
      '+++ b/src/server/services/__fixtures__/team-worker-cli.ts',
      '@@ -10,0 +11,1 @@',
      '+const delay = 0',
      'diff --git a/src/services/compact/__fixtures__/transcript.ts b/src/services/compact/__fixtures__/transcript.ts',
      '--- a/src/services/compact/__fixtures__/transcript.ts',
      '+++ b/src/services/compact/__fixtures__/transcript.ts',
      '@@ -1,0 +1,1 @@',
      '+export const fixture = true',
    ].join('\n'))

    const result = evaluateChangedLineCoverage(changedLines, new Map(), CHANGED_LINE_SCOPES, 90)

    expect(result.files).toEqual([])
    expect(result.failures).toEqual([])
  })

  test.each(['__tests__', 'fixtures', '__fixtures__'])('excludes adapter %s fixtures while enforcing production coverage', directory => {
    const changed = new Map([
      [`adapters/feishu/${directory}/transport.ts`, new Set([1])],
      ['adapters/feishu/http-client.ts', new Set([1])],
    ])
    const result = evaluateChangedLineCoverage(changed, new Map(), CHANGED_LINE_SCOPES, 90)
    expect(result.files.map(file => file.file)).toEqual(['adapters/feishu/http-client.ts'])
    expect(result.total).toBe(1)
    expect(result.failures).toEqual([
      'changed-lines: coverage 0% is below minimum 90%',
      'changed-lines: adapters/feishu/http-client.ts: no coverage data for changed source file',
    ])
  })

  test('reports changed lines of a failed suite as unmeasured instead of uncovered', () => {
    const changedLines = parseChangedLinesFromDiff([
      'diff --git a/desktop/src/main.tsx b/desktop/src/main.tsx',
      '--- a/desktop/src/main.tsx',
      '+++ b/desktop/src/main.tsx',
      '@@ -20,0 +21,2 @@',
      '+bootstrapDesktopApp()',
      '+renderRoot()',
      'diff --git a/src/server/routes.ts b/src/server/routes.ts',
      '--- a/src/server/routes.ts',
      '+++ b/src/server/routes.ts',
      '@@ -10,0 +11,1 @@',
      '+const covered = true',
    ].join('\n'))

    const result = evaluateChangedLineCoverage(
      changedLines,
      new Map([
        ['src/server/routes.ts', {
          suiteId: 'server-api',
          executableLines: new Set([11]),
          coveredLines: new Set([11]),
        }],
      ]),
      [
        { id: 'server-api', title: 'Server/API', includePrefixes: ['src/server/'] },
        { id: 'desktop', title: 'Desktop', includePrefixes: ['desktop/src/'] },
      ],
      90,
      new Map([['desktop', 'desktop: coverage command exited with 1']]),
    )

    // The desktop suite failing is its own failure; it must not also read as 0% coverage.
    expect(result.pct).toBe(100)
    expect(result.total).toBe(1)
    expect(result.unmeasured).toBe(2)
    expect(result.failures).toEqual([])
    expect(result.files).toContainEqual({
      file: 'desktop/src/main.tsx',
      suiteId: 'desktop',
      covered: 0,
      total: 2,
      pct: 0,
      unmeasured: true,
      reason: 'not measured: desktop: coverage command exited with 1',
    })
  })

  test('reports minimum threshold failures', () => {
    const failures = evaluateThresholds([
      {
        id: 'root-server',
        title: 'Root',
        status: 'passed',
        command: ['bun', 'test'],
        durationMs: 1,
        logPath: 'coverage.log',
        summary: {
          lines: { total: 100, covered: 79, pct: 79 },
          functions: { total: 10, covered: 9, pct: 90 },
          branches: { total: 10, covered: 8, pct: 80 },
          statements: { total: 100, covered: 79, pct: 79 },
        },
      },
    ], {
      schemaVersion: 1,
      minimums: {
        'root-server': {
          lines: 80,
        },
      },
    })

    expect(failures).toEqual(['root-server: lines coverage 79% is below minimum 80%'])
  })

  test('treats failed suite execution as a coverage failure', () => {
    const failures = evaluateThresholds([
      {
        id: 'desktop',
        title: 'Desktop',
        status: 'failed',
        command: ['bun', 'run', 'test'],
        durationMs: 1,
        logPath: 'coverage.log',
        error: 'coverage command exited with 1',
      },
    ], {
      schemaVersion: 1,
      minimums: {},
    })

    expect(failures).toEqual(['desktop: coverage command exited with 1'])
  })

  test('collects non-quarantined server tests when review windows have expired', () => {
    const root = mkdtempSync(join(tmpdir(), 'agentmates-coverage-'))
    try {
      mkdirSync(join(root, 'src/server/__tests__'), { recursive: true })
      mkdirSync(join(root, 'src/services'), { recursive: true })
      mkdirSync(join(root, 'src/tools'), { recursive: true })
      mkdirSync(join(root, 'src/utils'), { recursive: true })
      mkdirSync(join(root, 'tests'), { recursive: true })
      writeFileSync(join(root, 'src/server/__tests__/active.test.ts'), '')
      writeFileSync(join(root, 'src/server/__tests__/component.test.tsx'), '')
      writeFileSync(join(root, 'src/services/runtime.test.ts'), '')
      writeFileSync(join(root, 'tests/root.test.ts'), '')
      const quarantined = ['src/server/__tests__/quarantined.test.ts', 'tests/quarantined.test.ts']
      for (const path of quarantined) writeFileSync(join(root, path), '')

      const files = collectServerTestFiles(root, {
        quarantined: quarantined.map(path => ({
          id: path,
          path,
          reason: 'Known instability under review.',
          owner: 'maintainers',
          reviewAfter: '2026-01-01',
          exitCriteria: 'Make deterministic or remove from quarantine.',
        })),
      })

      expect(files).toEqual([
        'src/server/__tests__/active.test.ts',
        'src/server/__tests__/component.test.tsx',
        'src/services/runtime.test.ts',
        'tests/root.test.ts',
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('does not require every suite to exist in the ratchet baseline', () => {
    const failures = evaluateThresholds([
      {
        id: 'new-suite',
        title: 'New suite',
        status: 'passed',
        command: ['bun', 'test'],
        durationMs: 1,
        logPath: 'coverage.log',
        summary: {
          lines: { total: 100, covered: 90, pct: 90 },
          functions: { total: 10, covered: 9, pct: 90 },
          branches: { total: 10, covered: 8, pct: 80 },
          statements: { total: 100, covered: 90, pct: 90 },
        },
      },
    ], {
      schemaVersion: 1,
      minimums: {
        'new-suite': {
          branches: 85,
        },
      },
      ratchet: {
        baselinePath: 'scripts/quality-gate/coverage-baseline.json',
        allowedDropPercent: 0,
      },
    })

    expect(failures).toEqual(['new-suite: branches coverage 80% is below minimum 85%'])
  })
})

describe('coverage gate scope and process reporting', () => {
  async function fixture(options: {
    strategy: 'explicit-base' | 'dirty-worktree' | 'branch-fallback' | 'staged-only' | 'none' | 'reporters-only'
    missingSources?: Record<string, string>
    signal?: 'root-server' | 'adapters' | 'desktop'
    baseRef?: string
    missingDesktopLcov?: boolean
  }) {
    const root = mkdtempSync(join(tmpdir(), 'agentmates-coverage-scope-'))
    const files = ['src/server/routes.ts', 'src/tools/tool.ts', 'src/utils/util.ts', 'src/services/runtime.ts']
    function prepareDiff() {
      const git = (...args: string[]) => {
        const result = Bun.spawnSync(['git', ...args], { cwd: root, stdout: 'pipe', stderr: 'pipe' })
        expect(result.exitCode).toBe(0)
        return new TextDecoder().decode(result.stdout).trim()
      }
      git('init', '-b', 'main')
      git('config', 'user.name', 'Coverage Fixture')
      git('config', 'user.email', 'coverage@example.invalid')
      git('add', '.')
      git('commit', '-m', 'fixture base')
      const base = git('rev-parse', 'HEAD')
      git('update-ref', 'refs/remotes/origin/main', base)
      git('checkout', '-b', 'fixture-branch')
      writeFileSync(join(root, files[0]!), 'export const first = 1\nexport const committed = 3\n')
      git('add', files[0]!)
      for (const [file, source] of Object.entries(options.missingSources ?? {})) {
        writeFileSync(join(root, file), source)
        git('add', file)
      }
      git('commit', '-m', 'fixture committed change')
      for (const file of Object.keys(options.missingSources ?? {})) {
        writeFileSync(join(root, file), 'export type Dirty = string\n')
      }
      if (options.strategy === 'none' || options.strategy === 'staged-only') git('checkout', 'main')
      if (options.strategy !== 'none' && options.strategy !== 'branch-fallback') {
        writeFileSync(join(root, files[2]!), 'export const first = 1\nexport const staged = 4\n')
        git('add', files[2]!)
      }
      if (options.strategy === 'explicit-base' || options.strategy === 'dirty-worktree') {
        writeFileSync(join(root, files[1]!), 'export const first = 1\nexport const unstaged = 5\n')
      }
      writeFileSync(join(root, 'src/server/untracked.ts'), 'export const untracked = true\n')
      return base
    }
    let spawn: ReturnType<typeof spyOn> | undefined
    try {
      for (const directory of ['src/server', 'src/tools', 'src/utils', 'src/services', 'adapters', 'desktop']) {
        mkdirSync(join(root, directory), { recursive: true })
      }
      for (const file of files) writeFileSync(join(root, file), 'export const first = 1\nexport const second = 2\n')
      writeFileSync(join(root, 'src/fixture.test.ts'), '')
      const base = options.strategy === 'reporters-only' ? undefined : prepareDiff()
      const thresholdsPath = join(root, 'thresholds.json')
      const changedLines = base === undefined ? undefined : { minimumPercent: 90 }
      writeFileSync(thresholdsPath, JSON.stringify({ schemaVersion: 1, minimums: {}, changedLines }))
      spawn = spyOn(coverageRuntime, 'spawn').mockImplementation((_command, config) => {
        expect(fstatSync(config.stdout).isFile()).toBe(true)
        expect(config.stderr).toBe(config.stdout)
        const rootRun = config.cwd === root
        const suite = rootRun ? 'root-server' : config.cwd.endsWith('adapters') ? 'adapters' : 'desktop'
        const directory = join(root, 'artifacts', 'fixture', suite)
        mkdirSync(directory, { recursive: true })
        const sources = rootRun ? files : [suite === 'adapters' ? 'adapters/a.ts' : 'desktop/src/a.ts']
        if (suite !== 'desktop' || !options.missingDesktopLcov) {
          writeFileSync(join(directory, 'lcov.info'), sources.map(file => (
            `SF:${file}\nDA:1,1\nDA:2,1\nLF:2\nLH:2\nend_of_record\n`
          )).join(''))
        }
        if (suite === 'desktop') {
          const metric = { total: 2, covered: 2, pct: 100 }
          writeFileSync(join(directory, 'coverage-summary.json'), JSON.stringify({
            total: { lines: metric, functions: metric, branches: metric, statements: metric },
          }))
        }
        writeSync(config.stdout, 'Ran 1 test across 1 file.\n')
        // A signal can accompany a misleading zero exit in a subprocess result.
        return { exited: Promise.resolve(rootRun && options.signal !== suite ? 7 : 0), signalCode: options.signal === suite ? 'SIGTERM' : null }
      })
      const report = await runCoverageGate({
        rootDir: root,
        artifactsDir: join(root, 'artifacts'),
        runId: 'fixture',
        thresholdsPath,
        ...(options.strategy === 'explicit-base' ? { changedBaseRef: options.baseRef ?? ` ${base} ` } : {}),
      })
      const markdown = readFileSync(join(report.outputDir, 'coverage-report.md'), 'utf8')
      const persisted = JSON.parse(readFileSync(join(report.outputDir, 'coverage-report.json'), 'utf8'))
      return { report, persisted, markdown, base }
    } finally {
      spawn?.mockRestore()
      rmSync(root, { recursive: true, force: true })
    }
  }

  test.each([
    ['true', 'lcovonly'],
    ['false', 'lcov'],
  ])('keeps desktop LCOV and limits HTML to local runs with GITHUB_ACTIONS=%s', async (actions, reporter) => {
    const original = process.env.GITHUB_ACTIONS
    try {
      process.env.GITHUB_ACTIONS = actions
      const { report } = await fixture({ strategy: 'reporters-only' })
      const desktop = report.suites.find(suite => suite.id === 'desktop')
      expect(desktop?.status).toBe('passed')
      expect(desktop?.command.filter(arg => arg.startsWith('--coverage.reporter='))).toEqual([
        '--coverage.reporter=json-summary',
        `--coverage.reporter=${reporter}`,
      ])
    } finally {
      if (original === undefined) delete process.env.GITHUB_ACTIONS
      else process.env.GITHUB_ACTIONS = original
    }
  })

  test.each([
    ['explicit-base', ['src/server/routes.ts'], { committed: true, staged: false, unstaged: false, untracked: false }],
    ['dirty-worktree', ['src/tools/tool.ts', 'src/utils/util.ts'], { committed: false, staged: true, unstaged: true, untracked: false }],
    ['branch-fallback', ['src/server/routes.ts'], { committed: true, staged: false, unstaged: false, untracked: false }],
  ] as const)('discloses %s diff scope without altering the changed-line denominator', async (strategy, files, includes) => {
    const { report, persisted, markdown, base } = await fixture({ strategy })
    expect(report.changedLines?.files.map(file => file.file)).toEqual([...files])
    expect(report.changedLines?.total).toBe(files.length)
    expect(report.changedLines?.scope).toMatchObject({
      strategy,
      baseRef: strategy === 'explicit-base' ? base : strategy === 'dirty-worktree' ? 'HEAD' : 'origin/main',
      includes,
      diffArgs: ['diff', '--unified=0', '--no-ext-diff', strategy === 'explicit-base' ? `${base}...HEAD` : strategy === 'dirty-worktree' ? 'HEAD' : 'origin/main...HEAD', '--'],
    })
    expect(persisted.changedLines.scope).toEqual(report.changedLines?.scope)
    expect(markdown).toContain(`Strategy: ${strategy}`)
    expect(markdown).toContain('untracked=false')
    expect(markdown).toContain('staged-only')
    expect(report.suites.slice(0, 3).every(suite => suite.status === 'passed')).toBe(true)
    expect(report.suites[0]).toMatchObject({ exitCode: 7, signalCode: null, lcovAvailable: true })
    expect(report.suites[0]?.note).toContain('exited with 7')
  })

  test('reports erased types but counts missing runtime code from the actual diff target', async () => {
    const { report, persisted, markdown } = await fixture({
      strategy: 'explicit-base',
      missingSources: {
        'src/services/message.ts': 'import type { User } from "./user"\nexport type Message = User | string\n',
        'src/services/enum.ts': 'export enum State { Ready }\n',
        'src/services/import.ts': 'import { run } from "./setup"\nexport type Result = ReturnType<typeof run>\n',
        'src/services/mixed.ts': 'export type Message = string\nif (false) run()\n',
        'src/services/invalid.ts': 'export const =\n',
      },
    })
    expect(persisted.changedLines.noRuntimeOutput).toEqual(['src/services/message.ts'])
    expect(markdown).toContain('src/services/message.ts')
    expect(report.changedLines?.total).toBe(7)
    expect(report.changedLines?.files.filter(file => !file.covered).map(file => file.file)).toEqual([
      'src/services/enum.ts', 'src/services/import.ts', 'src/services/invalid.ts', 'src/services/mixed.ts',
    ])
    expect(report.failures).toContain('changed-lines: src/services/mixed.ts: no coverage data for changed source file')
  })

  test('checks type erasure against the working tree when the diff includes local edits', async () => {
    const { report } = await fixture({
      strategy: 'dirty-worktree',
      missingSources: { 'src/services/local.ts': 'export const initial = 1\n' },
    })
    expect(report.changedLines?.noRuntimeOutput).toEqual(['src/services/local.ts'])
    expect(report.failures).toEqual([])
  })

  test('uses HEAD for staged-only changes on main and excludes untracked files', async () => {
    const { report, persisted, markdown } = await fixture({ strategy: 'staged-only' })
    expect(report.changedLines?.scope).toEqual({
      strategy: 'dirty-worktree',
      baseRef: 'HEAD',
      diffArgs: ['diff', '--unified=0', '--no-ext-diff', 'HEAD', '--'],
      includes: { committed: false, staged: true, unstaged: true, untracked: false },
    })
    expect(report.changedLines?.files.map(file => file.file)).toEqual(['src/utils/util.ts'])
    expect(persisted.changedLines).toEqual(report.changedLines)
    expect(markdown).toContain('including staged-only')
  })

  test('discloses no selected diff when only untracked changes are on main', async () => {
    const { report } = await fixture({ strategy: 'none' })
    expect(report.changedLines?.scope).toEqual({
      strategy: 'none', includes: { committed: false, staged: false, unstaged: false, untracked: false },
    })
    expect(report.changedLines?.total).toBe(0)
    expect(report.changedLines?.pct).toBeNull()
    expect(report.failures).toEqual([])
  })

  test('fails with an unknown scope when an explicit diff cannot be collected', async () => {
    const { report, persisted, markdown } = await fixture({ strategy: 'explicit-base', baseRef: 'missing-fixture-ref' })
    const { changedLines } = report
    if (changedLines === undefined) throw new Error('Missing changed-line coverage for the failed diff')
    expect(changedLines.scope).toMatchObject({ strategy: 'explicit-base', baseRef: 'missing-fixture-ref' })
    expect(changedLines.scope?.error).toContain('unknown')
    expect(changedLines.total).toBe(0)
    expect(changedLines.pct).toBeNull()
    expect(changedLines.failures).toEqual([`changed-lines: ${changedLines.scope?.error}`])
    expect(report.failures).toEqual(changedLines.failures)
    expect(persisted.changedLines).toEqual(changedLines)
    expect(persisted.failures).toEqual(report.failures)
    expect(markdown).toContain('Changed lines are unknown')
    expect(markdown).not.toContain('No changed executable production lines')
  })

  test('a failed HEAD probe cannot fall through to a successful branch comparison', async () => {
    const spawnSync = Bun.spawnSync
    const probe = spyOn(Bun, 'spawnSync').mockImplementation(((command, options) => {
      if (command[0] === 'git' && command[1] === 'diff' && command[2] === '--name-only') {
        return { exitCode: 128, stdout: Buffer.alloc(0) }
      }
      return spawnSync(command, options)
    }) as typeof Bun.spawnSync)
    try {
      const { report } = await fixture({ strategy: 'branch-fallback' })
      expect(report.changedLines?.scope?.strategy).toBe('none')
      expect(report.changedLines?.scope?.error).toContain('scope discovery failed')
      expect(report.failures).toEqual([`changed-lines: ${report.changedLines?.scope?.error}`])
    } finally {
      probe.mockRestore()
    }
  })

  test('requires desktop LCOV even when a valid summary exists and the diff is empty', async () => {
    const { report } = await fixture({ strategy: 'none', missingDesktopLcov: true })
    expect(report.suites.find(suite => suite.id === 'desktop')?.status).toBe('failed')
    expect(report.failures).toEqual([expect.stringContaining('desktop: coverage command produced no usable LCOV')])
  })

  test.each(['adapters', 'desktop'] as const)('does not mistake a signalled %s process for a successful exit', async signal => {
    const { report } = await fixture({ strategy: 'explicit-base', signal })
    const suite = report.suites.find(suite => suite.id === signal)
    expect(suite).toMatchObject({ status: 'failed', exitCode: 0, signalCode: 'SIGTERM' })
    expect(suite?.error).toContain('signal SIGTERM')
    expect(report.failures).toHaveLength(1)
  })

  test('reports signalled root instrumentation as failed despite complete summary and LCOV', async () => {
    const { report, persisted, markdown } = await fixture({ strategy: 'explicit-base', signal: 'root-server' })
    for (const suite of report.suites.slice(0, 3)) {
      expect(suite).toMatchObject({ status: 'failed', exitCode: 0, signalCode: 'SIGTERM', lcovAvailable: true })
      expect(suite.error).toContain('signal SIGTERM')
      expect(suite.note).toBeUndefined()
      expect(suite.summary).toBeUndefined()
    }
    expect(report.failures).toHaveLength(3)
    expect(persisted.suites[0].signalCode).toBe('SIGTERM')
    expect(markdown).toContain('signal=SIGTERM')
    expect(markdown).toContain('LCOV=available')
    expect(report.changedLines?.unmeasured).toBe(1)
  })
})

describe('coverage subprocess output', () => {
  test('publishes phase and live capture before the child exits', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentmates-coverage-progress-'))
    const logPath = join(root, 'reports', 'coverage.log')
    const events: string[] = []
    const log = spyOn(console, 'log').mockImplementation(message => { events.push(String(message)) })
    const script = join(root, 'child.ts')
    let pending: ReturnType<typeof runCommand> | undefined
    try {
      writeFileSync(script, `
        import { existsSync, writeFileSync, writeSync } from 'node:fs'
        writeSync(1, 'live partial output\\n')
        writeFileSync('ready', '')
        const deadline = Date.now() + 2000
        while (!existsSync('release') && Date.now() < deadline) await Bun.sleep(5)
        if (!existsSync('release')) throw new Error('fixture was not released')
      `)
      pending = runCommand([process.execPath, '--no-env-file', script], root, logPath, root)
      for (let attempt = 0; attempt < 400 && !existsSync(join(root, 'ready')); attempt++) await Bun.sleep(5)
      expect(existsSync(join(root, 'ready'))).toBe(true)
      const start = JSON.parse(events.find(event => event.startsWith('[coverage] '))!.slice(11))
      expect(start).toMatchObject({ phase: 'start', logPath, cwd: root })
      expect(start.capturePath.startsWith(join(root, 'live-'))).toBe(true)
      expect(readFileSync(start.capturePath, 'utf8')).toBe('live partial output\n')
      expect(events).toHaveLength(1)
      expect(existsSync(`${logPath}.process.json`)).toBe(false)
      writeFileSync(join(root, 'release'), '')
      const result = await pending
      const end = JSON.parse(events[1]!.slice(11))
      expect(end).toMatchObject({ phase: 'end', exitCode: 0, signalCode: null, logPath, durationMs: result.durationMs })
      expect(result.output).toBe('live partial output\n')
      expect(existsSync(start.capturePath)).toBe(false)
      expect(JSON.parse(readFileSync(`${logPath}.process.json`, 'utf8'))).toMatchObject({
        capturePath: start.capturePath, startedAt: start.startedAt, finishedAt: end.finishedAt,
      })
    } finally {
      writeFileSync(join(root, 'release'), '')
      await pending?.catch(() => {})
      log.mockRestore()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('persists spawn failure and partial output before removing the sandbox and rethrowing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentmates-coverage-spawn-'))
    const logPath = join(root, 'coverage.log')
    const failure = new Error('fixture spawn failed')
    let sandboxHome = ''
    const spawn = spyOn(coverageRuntime, 'spawn').mockImplementation((_command, options) => {
      sandboxHome = options.env.HOME
      expect(fstatSync(options.stdout).isFile()).toBe(true)
      expect(options.stderr).toBe(options.stdout)
      writeSync(options.stdout, 'partial spawn diagnostic\n')
      throw failure
    })
    try {
      await expect(runCommand(['fixture-command'], root, logPath)).rejects.toBe(failure)
      expect(existsSync(sandboxHome)).toBe(false)
      expect(readFileSync(logPath, 'utf8')).toBe('$ fixture-command\npartial spawn diagnostic\n')
      const diagnostics = JSON.parse(readFileSync(`${logPath}.process.json`, 'utf8'))
      expect(diagnostics).toMatchObject({ exitCode: null, signalCode: null, error: 'fixture spawn failed' })
      expect(diagnostics.durationMs).toBeGreaterThanOrEqual(0)
    } finally {
      spawn.mockRestore()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('persists real missing-executable errors without manufacturing an exit code', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentmates-coverage-missing-'))
    const logPath = join(root, 'coverage.log')
    try {
      await expect(runCommand([join(root, 'absent-executable')], root, logPath)).rejects.toThrow()
      const diagnostics = JSON.parse(readFileSync(`${logPath}.process.json`, 'utf8'))
      expect(diagnostics).toMatchObject({ exitCode: null, signalCode: null })
      expect(diagnostics.error).toBeTruthy()
      expect(existsSync(diagnostics.capturePath)).toBe(false)
      expect(readFileSync(logPath, 'utf8')).toContain('absent-executable')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('persists signal diagnostics and partial output without sending a signal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentmates-coverage-signal-'))
    const logPath = join(root, 'coverage.log')
    const command = ['fixture-signalled-command']
    const spawn = spyOn(coverageRuntime, 'spawn').mockImplementation((_command, options) => {
      writeSync(options.stderr, 'partial signal output\n')
      return { exited: Promise.resolve(143), signalCode: 'SIGTERM' }
    })
    try {
      const result = await runCommand(command, root, logPath)
      const diagnostics = JSON.parse(readFileSync(`${logPath}.process.json`, 'utf8'))
      expect(result.signalCode).toBe('SIGTERM')
      expect(diagnostics).toMatchObject({
        command,
        cwd: root,
        exitCode: 143,
        signalCode: 'SIGTERM',
        durationMs: result.durationMs,
        runnerRuntime: { executable: process.execPath, bunVersion: Bun.version },
      })
      expect(diagnostics.durationMs).toBeGreaterThanOrEqual(0)
      expect(result.output).toBe('partial signal output\n')
      expect(readFileSync(logPath, 'utf8')).toBe(`$ ${command.join(' ')}\npartial signal output\n`)
      expect(existsSync(diagnostics.capturePath)).toBe(false)
    } finally {
      spawn.mockRestore()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test.each(['root', 'adapters'])('isolates %s globals and module caches while retaining coverage from every test file', async suite => {
    const root = mkdtempSync(join(tmpdir(), 'agentmates-coverage-isolation-'))
    const outputDir = join(root, 'coverage')
    try {
      mkdirSync(join(root, 'src'))
      mkdirSync(join(root, 'tests'))
      writeFileSync(join(root, 'preload.ts'), 'globalThis.coverageFixturePreload = true\n')
      writeFileSync(join(root, 'src', 'shared.ts'), [
        'let cached: string | undefined',
        'export function first() {',
        "  return cached ??= 'first'",
        '}',
        'export function second() {',
        "  return cached ??= 'second'",
        '}',
        'export function unused() {',
        "  return 'unused'",
        '}',
      ].join('\n'))
      for (const name of ['first', 'second']) {
        writeFileSync(join(root, 'src', `${name}.ts`), `export function value() { return '${name}' }\n`)
        const file = `${name === 'first' ? 'src' : 'tests'}/${name}.test.ts`
        writeFileSync(join(root, file), `
          import { expect, test } from 'bun:test'
          import { ${name} } from '../src/shared'
          import { value } from '../src/${name}'
          test('${name} has a fresh global and module cache', () => {
            expect(globalThis.coverageFixturePreload).toBe(${suite === 'root' ? 'true' : 'undefined'})
            expect(globalThis.coverageFixtureState).toBeUndefined()
            globalThis.coverageFixtureState = '${name}'
            expect(${name}()).toBe('${name}')
            expect(value()).toBe('${name}')
          })
        `)
      }
      const command = suite === 'root'
        ? buildRootCoverageCommand(outputDir, collectServerTestFiles(root), root)
        : buildAdaptersCoverageCommand(outputDir)
      command[0] = process.execPath
      const result = await runCommand(command, root, join(root, 'coverage.log'))
      expect({ exitCode: result.exitCode, output: result.output }).toMatchObject({ exitCode: 0 })
      expect(parseBunTestFileCount(result.output)).toBe(2)
      const lcov = readFileSync(join(outputDir, suite === 'root' ? 'root-server' : 'adapters', 'lcov.info'), 'utf8')
      for (const name of ['first', 'second', 'shared']) {
        const summary = parseLcov(lcov, {
          rootDir: root,
          scope: { id: name, title: name, includePrefixes: [`src/${name}.ts`] },
        })
        expect(summary.lines.total).toBeGreaterThan(0)
        if (name === 'shared') {
          // Two isolated files hit different functions in one source. Its
          // denominator stays three, and the uncalled function stays uncovered.
          expect(summary.functions).toEqual({ total: 3, covered: 2, pct: 66.67 })
          expect(summary.lines).toEqual({ total: 6, covered: 5, pct: 83.33 })
          const sharedRecord = lcov.split('end_of_record')
            .find(record => /^SF:.*src\/shared\.ts$/m.test(record))
          expect(sharedRecord).toMatch(/^DA:3,[1-9]\d*$/m)
          expect(sharedRecord).toMatch(/^DA:6,[1-9]\d*$/m)
          expect(sharedRecord).toMatch(/^DA:8,0$/m)
        } else {
          expect(summary.lines.pct).toBe(100)
          expect(summary.functions).toEqual({ total: 1, covered: 1, pct: 100 })
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('initializes macros in the real coverage subprocess when bunfig only configures run preloads', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentmates-coverage-preload-'))
    const outputDir = join(root, 'coverage')
    try {
      mkdirSync(join(root, 'src'))
      // This is the repository's bunfig shape. Top-level preloads apply to
      // `bun run`; `bun test` requires test.preload or an explicit --preload.
      writeFileSync(join(root, 'bunfig.toml'), 'preload = ["./preload.ts"]\n')
      writeFileSync(join(root, 'preload.ts'), "globalThis.MACRO = { VERSION: 'coverage-fixture' }\n")
      writeFileSync(join(root, 'src', 'version.ts'), 'export function version() { return MACRO.VERSION }\n')
      writeFileSync(join(root, 'src', 'fixture.test.ts'), `
        import { expect, test } from 'bun:test'
        import { join } from 'node:path'
        import { version } from './version'
        test('coverage macro startup contract', () => {
          expect(version()).toBe('coverage-fixture')
          expect(process.env.HOME).toContain('agentmates-coverage-test-')
          expect(process.env.CLAUDE_CONFIG_DIR).toBe(join(process.env.HOME!, '.claude'))
        })
      `)
      const command = buildRootCoverageCommand(outputDir, ['src/fixture.test.ts'], root)
      command[0] = process.execPath
      const withoutPreload = command.filter((arg, index) => (
        arg !== '--preload' && command[index - 1] !== '--preload'
      ))
      const before = await runCommand(withoutPreload, root, join(root, 'before.log'))
      expect(before.exitCode).not.toBe(0)
      expect(before.output).toContain('MACRO is not defined')

      const result = await runCommand(command, root, join(root, 'after.log'))
      expect(result.exitCode).toBe(0)
      expect(parseBunTestFileCount(result.output)).toBe(1)
      expect(hasUsableLcov(readFileSync(join(outputDir, 'root-server', 'lcov.info'), 'utf8'))).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('preserves output when the reporter replaces its destination directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentmates-coverage-cleanup-'))
    const script = join(root, 'reporter.ts')
    const logPath = join(root, 'reports', 'coverage.log')
    try {
      writeFileSync(script, `
        import { mkdirSync, rmSync, writeFileSync, writeSync } from 'node:fs'
        writeSync(1, 'before report cleanup\\n')
        // Vitest removes reportsDirectory before emitting its coverage files.
        rmSync('reports', { recursive: true, force: true })
        mkdirSync('reports')
        writeFileSync('reports/lcov.info', 'SF:src/example.ts\\nDA:1,1\\nLF:1\\nLH:1\\nend_of_record\\n')
        writeSync(2, 'after report cleanup\\n')
      `)
      const command = [process.execPath, '--no-env-file', script]
      const result = await runCommand(command, root, logPath)
      expect(result.exitCode).toBe(0)
      expect(result.output).toBe('before report cleanup\nafter report cleanup\n')
      expect(readFileSync(logPath, 'utf8')).toBe(`$ ${command.join(' ')}\n${result.output}`)
      expect(hasUsableLcov(readFileSync(join(root, 'reports', 'lcov.info'), 'utf8'))).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('captures large synchronous reports to regular files without losing artifacts or exit status', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentmates-coverage-output-'))
    const script = join(root, 'reporter.ts')
    const logPath = join(root, 'logs', 'coverage.log')
    const summary = '\nRan 1 test across 1 file. [1.00ms]\n'
    const lcov = 'SF:src/example.ts\nDA:1,1\nLF:1\nLH:1\nend_of_record\n'
    const rounds = 128
    const chunkSize = 64 * 1024
    try {
      writeFileSync(script, `
        import { fstatSync, writeSync, writeFileSync } from 'node:fs'
        // A synchronous reporter must not depend on a nonblocking pipe's
        // available buffer capacity. Assert the child receives disk-backed FDs.
        if (!fstatSync(1).isFile() || !fstatSync(2).isFile()) {
          throw new Error('synchronous coverage reporter requires regular output files')
        }
        const stdoutChunk = Buffer.alloc(${chunkSize}, 'o')
        const stderrChunk = Buffer.alloc(${chunkSize}, 'e')
        for (let round = 0; round < ${rounds}; round++) {
          writeSync(1, stdoutChunk)
          writeSync(2, stderrChunk)
        }
        writeFileSync('lcov.info', ${JSON.stringify(lcov)})
        writeSync(2, ${JSON.stringify(summary)})
        process.exit(7)
      `)
      const command = [process.execPath, '--no-env-file', script]
      const result = await runCommand(command, root, logPath)
      expect(result.exitCode).toBe(7)
      expect(result.signalCode).toBeNull()
      expect(JSON.parse(readFileSync(`${logPath}.process.json`, 'utf8'))).toMatchObject({
        command,
        cwd: root,
        exitCode: 7,
        signalCode: null,
        durationMs: result.durationMs,
      })
      expect(parseBunTestFileCount(result.output)).toBe(1)
      expect(result.output.length).toBe(rounds * chunkSize * 2 + summary.length)
      const expected = createHash('sha256')
      for (let round = 0; round < rounds; round++) {
        expected.update(Buffer.alloc(chunkSize, 'o'))
        expected.update(Buffer.alloc(chunkSize, 'e'))
      }
      expected.update(summary)
      expect(createHash('sha256').update(result.output).digest('hex'))
        .toBe(expected.digest('hex'))
      expect(readFileSync(logPath, 'utf8').slice(`$ ${command.join(' ')}\n`.length))
        .toBe(result.output)
      expect(hasUsableLcov(readFileSync(join(root, 'lcov.info'), 'utf8'))).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  // Root ignores directory permissions, so only a non-root POSIX run proves the retry.
  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('removes a sandbox whose tests left read-only directories behind', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentmates-coverage-readonly-'))
    const script = join(root, 'leaves-readonly.ts')
    const logPath = join(root, 'logs', 'coverage.log')
    try {
      writeFileSync(script, `
        import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
        import { tmpdir } from 'node:os'
        import { join } from 'node:path'
        // Mirrors a fixture that restores a read-only mode and fails before cleanup.
        const locked = join(tmpdir(), 'fixture', 'locked')
        mkdirSync(join(locked, 'nested'), { recursive: true })
        writeFileSync(join(locked, 'nested', 'data.txt'), 'read-only data')
        chmodSync(join(locked, 'nested'), 0o500)
        chmodSync(locked, 0o500)
        process.stdout.write(process.env.HOME ?? '')
      `)
      const warnings: string[] = []
      const originalWarn = console.warn
      console.warn = (message: string) => { warnings.push(message) }
      let result: Awaited<ReturnType<typeof runCommand>>
      try {
        result = await runCommand([process.execPath, '--no-env-file', script], root, logPath)
      } finally {
        console.warn = originalWarn
      }
      expect(result.exitCode).toBe(0)
      expect(result.output).toContain('agentmates-coverage-test-')
      expect(existsSync(result.output)).toBe(false)
      expect(warnings).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('reports a sandbox it cannot remove instead of failing the finished run', () => {
    const warnings: string[] = []
    expect(() => removeSandboxHome(join(tmpdir(), 'agentmates-coverage-missing-\0-sandbox'), message => warnings.push(message))).not.toThrow()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('could not remove test sandbox')
  })
})
