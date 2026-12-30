import { expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../scripts/pr/test-environment.js'
import { startMockLlmServer } from '../../scripts/quality-gate/mock-llm/server.js'

// Bun folds feature() when loading the entrypoint, so use a fresh process.
async function runCli(flags: string[], args: string[], input = '', env: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'cli-features-'))
  const root = join(import.meta.dir, '../..')
  try {
    const child = Bun.spawn([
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
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 15_000,
    })
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ])
    return { exitCode, stdout, stderr }
  } finally {
    removeTestSandbox(home, 'cli-features')
  }
}

test.each(['CACHED_MICROCOMPACT', 'PROACTIVE'])('%s alone cannot advertise an unavailable capability', async flag => {
  const result = await runCli(['DUMP_SYSTEM_PROMPT', flag], ['--dump-system-prompt', '--model', 'fixture-model'])
  expect(result.exitCode, result.stderr).toBe(0)
  const prompt = result.stdout
  expect(prompt).toContain('You are an interactive agent')
  expect(prompt).not.toContain('# Function Result Clearing')
  expect(prompt).not.toContain('# Autonomous work')
}, 20_000)

test.each(['flag', 'environment'])('an explicit proactive request via %s fails before model execution', async source => {
  const result = await runCli(['PROACTIVE'], [
    '--bare', '-p', '--no-session-persistence', ...(source === 'flag' ? ['--proactive'] : []), 'offline',
  ], '', source === 'environment' ? { CLAUDE_CODE_PROACTIVE: '1' } : {})
  expect(result.exitCode, result.stderr).toBe(1)
  expect(result.stderr).toContain('Proactive mode is unavailable')
  expect(result.stdout).toBe('')
}, 20_000)

test('unavailable proactive control returns an error without breaking the SDK stream', async () => {
  const requests = [
    { subtype: 'set_proactive', enabled: true },
    { subtype: 'set_proactive', enabled: false },
    { subtype: 'get_session_usage' },
  ]
  const input = requests.map((request, id) =>
    JSON.stringify({ type: 'control_request', request_id: String(id), request }) + '\n',
  ).join('')
  const result = await runCli(['PROACTIVE'], [
    '--bare', '-p', '--no-session-persistence', '--verbose',
    '--input-format', 'stream-json', '--output-format', 'stream-json',
  ], input)
  expect(result.exitCode, result.stderr).toBe(0)
  const events = result.stdout.trim().split('\n').map(line => JSON.parse(line))
  expect(events.filter(event => event.type === 'control_response')).toMatchObject([
    { response: { request_id: '0', subtype: 'error', error: expect.stringContaining('Proactive mode is unavailable') } },
    { response: { request_id: '1', subtype: 'error', error: expect.stringContaining('Proactive mode is unavailable') } },
    { response: { request_id: '2', subtype: 'success' } },
  ])
  expect(events.some(event => event.type === 'user' || event.type === 'assistant')).toBe(false)
}, 20_000)

test('unavailable compression modules preserve SDK context estimates and the next user turn', async () => {
  const server = startMockLlmServer(() => ({
    kind: 'message', stopReason: 'end_turn', content: [{ type: 'text', text: 'context intact' }],
  }))
  try {
    const input = [
      { type: 'control_request', request_id: 'usage', request: { subtype: 'get_context_usage', estimateOnly: true } },
      { type: 'user', session_id: '', parent_tool_use_id: null, message: { role: 'user', content: 'read the context' } },
    ].map(event => JSON.stringify(event) + '\n').join('')
    const result = await runCli(['HISTORY_SNIP', 'CONTEXT_COLLAPSE', 'REACTIVE_COMPACT'], [
      '--bare', '-p', '--no-session-persistence', '--verbose',
      '--input-format', 'stream-json', '--output-format', 'stream-json',
    ], input, {
      ANTHROPIC_BASE_URL: server.url,
      CLAUDE_CODE_MAX_RETRIES: '0',
      // Allow the loopback request in CI. The CLI records only in its temporary cwd.
      CI: '1',
      VCR_RECORD: '1',
    })
    expect(result.exitCode, result.stderr + result.stdout).toBe(0)
    const events = result.stdout.trim().split('\n').map(line => JSON.parse(line))
    const usage = events.find(event => event.type === 'control_response')?.response
    expect(usage).toMatchObject({ request_id: 'usage', subtype: 'success' })
    expect(usage.response.categories.map(category => category.name)).toContain('Autocompact buffer')
    expect(server.requests).toHaveLength(1)
    expect(events.filter(event => event.type === 'result')).toMatchObject([
      { is_error: false, result: 'context intact' },
    ])
  } finally {
    await server.stop()
  }
}, 20_000)
