import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { createOfflineTestEnvironment } from '../scripts/pr/test-environment.js'
import { createQualityGateSandbox } from '../scripts/quality-gate/sandbox.js'

test('standalone CLI routes help and rejects invalid launch settings before binding', async () => {
  const sandbox = createQualityGateSandbox({
    label: 'standalone-cli', seedProviders: false,
    source: createOfflineTestEnvironment({}), sourceConfigDir: process.env.CLAUDE_CONFIG_DIR,
    envOverrides: {
      ECHOFLOW_SKIP_DOTENV: '1', ANTHROPIC_API_KEY: 'fixture-key',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    },
  })
  async function run(args: string[], expected: number) {
    const child = Bun.spawn([
      process.execPath, '--no-env-file', '--no-install', join(import.meta.dir, '../bin/agentmates'),
      'standalone', ...args,
    ], { env: sandbox.env, cwd: sandbox.home, stdout: 'pipe', stderr: 'pipe', timeout: 10000 })
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ])
    expect(code, stderr).toBe(expected)
    return stdout + stderr
  }
  try {
    const help = await run(['--help'], 0)
    expect(help).toContain('standalone start')
    expect(help).toContain('grant-extensions')
    expect(help).toContain('revoke-login')
    for (const args of [['grants', 'unexpected'], ['grant-login'], ['grant-all', 'phone'], ['grant-im', 'phone', '--im']]) {
      expect(await run(args, 1)).toContain('standalone start')
    }
    const invalid = await run(['start', '--public-url', 'http://user:fixture-password@host.test'], 1)
    expect(invalid).toContain('HTTPS')
    expect(invalid).not.toContain('fixture-password')
    const start = ['start', '--public-url', 'https://host.test']
    expect(await run([...start, '--host', '0.0.0.0'], 1)).toContain('loopback')
    expect(await run([...start, '--port', '3456x'], 1)).toContain('port')
    expect(await run([...start, '--gateway-port', '3456'], 1)).toContain('must differ')
    expect(sandbox.detectUserStateMutations()).toEqual([])
  } finally {
    sandbox.cleanup()
  }
}, 30000)
