import { expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../scripts/pr/test-environment.js'

test('the CLI reports the version supplied by its preload outside the checkout', () => {
  const home = mkdtempSync(join(tmpdir(), 'cli-version-'))
  try {
    const root = join(import.meta.dir, '../..')
    const result = Bun.spawnSync([
      process.execPath, '--no-env-file', '--no-install', '--preload', join(root, 'preload.ts'),
      join(root, 'src/entrypoints/cli.tsx'), '--version',
    ], {
      cwd: home,
      env: createSandboxedTestEnvironment(home, { ECHOFLOW_LOCAL_VERSION: '1.2.3-fixture' }),
      timeout: 10_000,
    })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    expect(result.stdout.toString().trim()).toBe('1.2.3-fixture (EchoFlow AgentMates)')
  } finally {
    removeTestSandbox(home, 'cli-version')
  }
})
