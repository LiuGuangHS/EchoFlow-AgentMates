import { expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../scripts/pr/test-environment.js'

// Bun folds feature() when loading the entrypoint, so use a fresh process.
function runCli(flags: string[], args: string[], input = '', env: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'cli-features-'))
  const root = join(import.meta.dir, '../..')
  try {
    return Bun.spawnSync([
      process.execPath, '--no-env-file', '--no-install', '--preload', join(root, 'preload.ts'),
      '--feature=TRANSCRIPT_CLASSIFIER', ...flags.map(flag => '--feature=' + flag),
      join(root, 'src/entrypoints/cli.tsx'), ...args,
    ], {
      cwd: home,
      env: createSandboxedTestEnvironment(home, {
        ANTHROPIC_API_KEY: 'offline-feature-fixture',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_TELEMETRY: '1',
        ...env,
      }),
      stdin: input ? Buffer.from(input) : 'ignore',
      timeout: 15_000,
    })
  } finally {
    removeTestSandbox(home, 'cli-features')
  }
}

test.each(['CACHED_MICROCOMPACT', 'PROACTIVE'])('%s alone cannot advertise an unavailable capability', flag => {
  const result = runCli(['DUMP_SYSTEM_PROMPT', flag], ['--dump-system-prompt', '--model', 'fixture-model'])
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  const prompt = result.stdout.toString()
  expect(prompt).toContain('You are an interactive agent')
  expect(prompt).not.toContain('# Function Result Clearing')
  expect(prompt).not.toContain('# Autonomous work')
}, 20_000)

test.each(['flag', 'environment'])('an explicit proactive request via %s fails before model execution', source => {
  const result = runCli(['PROACTIVE'], [
    '--bare', '-p', '--no-session-persistence', ...(source === 'flag' ? ['--proactive'] : []), 'offline',
  ], '', source === 'environment' ? { CLAUDE_CODE_PROACTIVE: '1' } : {})
  expect(result.exitCode, result.stderr.toString()).toBe(1)
  expect(result.stderr.toString()).toContain('Proactive mode is unavailable')
  expect(result.stdout.toString()).toBe('')
}, 20_000)

test('unavailable proactive control returns an error without breaking the SDK stream', () => {
  const requests = [
    { subtype: 'set_proactive', enabled: true },
    { subtype: 'set_proactive', enabled: false },
    { subtype: 'get_session_usage' },
  ]
  const input = requests.map((request, id) =>
    JSON.stringify({ type: 'control_request', request_id: String(id), request }) + '\n',
  ).join('')
  const result = runCli(['PROACTIVE'], [
    '--bare', '-p', '--no-session-persistence', '--verbose',
    '--input-format', 'stream-json', '--output-format', 'stream-json',
  ], input)
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  const events = result.stdout.toString().trim().split('\n').map(line => JSON.parse(line))
  expect(events.filter(event => event.type === 'control_response')).toMatchObject([
    { response: { request_id: '0', subtype: 'error', error: expect.stringContaining('Proactive mode is unavailable') } },
    { response: { request_id: '1', subtype: 'error', error: expect.stringContaining('Proactive mode is unavailable') } },
    { response: { request_id: '2', subtype: 'success' } },
  ])
  expect(events.some(event => event.type === 'user' || event.type === 'assistant')).toBe(false)
}, 20_000)
