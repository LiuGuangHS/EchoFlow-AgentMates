import { expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../../scripts/pr/test-environment.js'

test('QQ reports online only when its gateway is ready', () => {
  const home = mkdtempSync(join(tmpdir(), 'qq-ready-'))
  try {
    // The entrypoint owns process-wide storage, signal handlers and the SDK module.
    const child = Bun.spawnSync([
      process.execPath, '--no-env-file', '--no-install', join(import.meta.dir, 'fixtures/connection-state.ts'),
    ], {
      env: createSandboxedTestEnvironment(home, {
        ADAPTER_SERVER_URL: 'ws://127.0.0.1:1', QQ_APP_ID: 'fixture-qq', QQ_APP_SECRET: 'fixture-secret',
      }),
      timeout: 8_000, killSignal: 'SIGKILL',
    })
    expect(child.exitCode, child.stderr.toString() + child.stdout.toString()).toBe(0)
  } finally {
    removeTestSandbox(home, 'qq-ready')
  }
}, 10_000)
