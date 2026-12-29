import { expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../../scripts/pr/test-environment.js'
import { SessionStore } from '../../common/session-store.js'

test('QQ reports online only when its gateway is ready', () => {
  const home = mkdtempSync(join(tmpdir(), 'qq-ready-'))
  try {
    // The entrypoint owns process-wide storage, signal handlers and the SDK module.
    const child = Bun.spawnSync([
      process.execPath, '--no-env-file', '--no-install', join(import.meta.dir, 'fixtures/connection-state.ts'),
    ], {
      env: createSandboxedTestEnvironment(home, {
        ADAPTER_SERVER_URL: 'ws://127.0.0.1:1', QQ_APP_ID: 'fixture-qq', QQ_APP_SECRET: 'fixture-secret',
        ADAPTER_DEFAULT_PROJECT_DIR: home, ADAPTER_ALLOWED_PROJECT_ROOTS: home,
      }),
      timeout: 8_000, killSignal: 'SIGKILL',
    })
    expect(child.exitCode, child.stderr.toString() + child.stdout.toString()).toBe(0)
    const file = join(home, '.claude', 'adapter-sessions.json')
    expect(new SessionStore(file, { platform: 'qq', accountId: 'fixture-qq' }).get('openid')?.sessionId).toBe('saved')
    expect(new SessionStore(file, { platform: 'qq', accountId: 'another' }).get('openid')).toBeNull()
  } finally {
    removeTestSandbox(home, 'qq-ready')
  }
}, 10_000)
