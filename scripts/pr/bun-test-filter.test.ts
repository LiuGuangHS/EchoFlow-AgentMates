import { describe, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rootBunTestFilter } from './bun-test-filter'
import { createSandboxedTestEnvironment } from './test-environment'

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
