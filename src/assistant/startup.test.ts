import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../scripts/pr/test-environment.js'
import { SDKControlGetSessionUsageResponseSchema } from '../entrypoints/sdk/controlSchemas.js'

const sdkArgs = [
  '--bare', '-p', '--no-session-persistence', '--verbose',
  '--input-format', 'stream-json', '--output-format', 'stream-json',
]
const settings = ['--settings', '{"assistant":true}']
const teammate = ['--agent-id', 'id', '--agent-name', 'member', '--team-name', 'fixture']
const usage = JSON.stringify({
  type: 'control_request', request_id: 'usage', request: { subtype: 'get_session_usage' },
}) + '\n'
const userTurn = JSON.stringify({
  type: 'user', session_id: '', parent_tool_use_id: null, message: { role: 'user', content: 'fixture' },
}) + '\n'

// Exercise the real CLI and SDK control stream in a fresh feature build per invocation.
async function runCli(scenario: string, args: string[], enabled = true, input = usage) {
  const home = mkdtempSync(join(tmpdir(), 'assistant-startup-'))
  try {
    const cwd = join(home, 'project')
    mkdirSync(cwd)
    if (scenario.startsWith('project-')) {
      mkdirSync(join(cwd, '.claude'))
      writeFileSync(join(cwd, '.claude', 'settings.json'), '{"assistant":true}')
    }
    const stdout = Bun.file(join(home, 'stdout'))
    const stderr = Bun.file(join(home, 'stderr'))
    const child = Bun.spawn([
      process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
      ...(enabled ? ['--feature=KAIROS'] : []),
      '--preload', join(import.meta.dir, '../../preload.ts'),
      '--preload', join(import.meta.dir, '__fixtures__/startup.ts'),
      join(import.meta.dir, '../entrypoints/cli.tsx'), ...args,
    ], {
      cwd,
      env: createSandboxedTestEnvironment(home, {
        PATH: process.env.PATH!,
        ASSISTANT_STARTUP_FIXTURE: scenario,
        ...(scenario === 'ordinary' ? {} : { CLAUDE_CODE_ENTRYPOINT: 'local-agent' }),
        ...(scenario === 'project-repl' ? {} : { ANTHROPIC_API_KEY: 'offline-fixture' }),
        CLAUDE_CODE_SIMPLE: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_TELEMETRY: '1',
        CI: '1',
      }),
      stdin: args.includes('--input-format') ? Buffer.from(input) : 'ignore',
      stdout, stderr, timeout: 15_000,
    })
    const code = await child.exited
    const errors = (await stderr.text()).trim()
    expect(errors).not.toContain('unexpected network request')
    return { code, stdout: await stdout.text(), stderr: errors }
  } finally {
    removeTestSandbox(home, 'assistant-startup')
  }
}

function expectUsage(result: Awaited<ReturnType<typeof runCli>>, exitCode = 0) {
  expect(result.code, result.stderr).toBe(exitCode)
  const events = result.stdout.trim().split('\n').map(line => JSON.parse(line))
  expect(events).toContainEqual(expect.objectContaining({
    type: 'control_response', response: expect.objectContaining({ request_id: 'usage', subtype: 'success' }),
  }))
  const usage = events.find(event => event.response?.request_id === 'usage')
  expect(SDKControlGetSessionUsageResponseSchema().safeParse(usage.response.response).success).toBe(true)
  expect(events.some(event => event.type === 'user' || event.type === 'assistant')).toBe(false)
}

test.each([
  { scenario: 'ordinary', enabled: false },
  { scenario: 'ordinary', enabled: true },
  { scenario: 'local-agent', enabled: true },
])('$scenario SDK answers usage with KAIROS=$enabled', async ({ scenario, enabled }) => {
  const result = await runCli(scenario, sdkArgs, enabled)
  expectUsage(result)
  expect(result.stderr).toBe('')
})

test('disabled builds do not register the daemon flag', async () => {
  const result = await runCli('missing', ['--assistant', ...sdkArgs], false)
  expect(result.code, result.stderr).toBe(1)
  expect(result.stderr).toContain("unknown option '--assistant'")
  expect(result.stdout).toBe('')
})

test('disabled builds ignore inherited assistant configuration', async () => {
  const result = await runCli('allowed', [...settings, ...sdkArgs], false)
  expectUsage(result)
  expect(result.stderr).toBe('')
})

test('an explicit daemon cannot silently become a teammate', async () => {
  const result = await runCli('missing', ['--assistant', ...teammate, ...sdkArgs])
  expect(result.code, result.stderr).toBe(1)
  expect(result.stderr).toBe('Error: --assistant requires a standalone session.')
  expect(result.stdout).toBe('')
})

test('help wins over the hidden daemon option even when the runtime is missing', async () => {
  const result = await runCli('missing', ['--assistant', '--help'])
  expect(result.code, result.stderr).toBe(0)
  expect(result.stdout).toContain('Usage: agentmates')
  expect(result.stdout).not.toContain('--assistant')
  expect(result.stderr).toBe('')
})

test('the daemon runtime is excluded when KAIROS is off', async () => {
  for (const enabled of [false, true]) {
    const build = await Bun.build({
      entrypoints: [join(import.meta.dir, '../main.tsx')],
      target: 'bun', external: ['*'], minify: { syntax: true },
      features: enabled ? ['KAIROS'] : [],
    })
    const code = await build.outputs[0].text()
    expect(code.includes('./assistant/runtime.js')).toBe(enabled)
    expect(code.includes('Force assistant mode')).toBe(enabled)
  }
})

test.each(['missing', 'marked', 'no-force', 'no-mode', 'no-forced-check', 'no-team', 'no-prompt'])(
  'explicit daemon rejects %s before CLI initialization', async scenario => {
    const result = await runCli(scenario, ['--assistant', ...sdkArgs])
    expect(result.code, result.stderr).toBe(1)
    expect(result.stderr).toBe('Error: Assistant mode is unavailable in this build.')
    expect(result.stdout).toBe('')
  },
)

test.each(['configured-missing', 'configured-incomplete', 'bad-mode', 'no-gate', 'marked-gate', 'invalid-gate'])(
  'configured daemon with %s stops before team setup or a normal send', async scenario => {
    const result = await runCli(scenario, [...settings, ...sdkArgs])
    expect(result.code, result.stderr).toBe(1)
    expect(result.stderr).toBe('Error: Assistant mode is unavailable in this build.')
    expect(result.stdout).toBe('')
  },
)

test.each([
  { scenario: 'allowed', args: settings, output: 'gate\nteam\nprompt\nactivation' },
  { scenario: 'no-force', args: settings, output: 'gate\nteam\nprompt\nactivation' },
  { scenario: 'activation-error', args: settings, output: 'gate\nteam\nprompt\nactivation' },
  { scenario: 'denied', args: settings, output: 'gate' },
  { scenario: 'invalid', args: settings, output: 'gate' },
  { scenario: 'stale-force', args: settings, output: 'gate' },
  { scenario: 'invalid-force', args: ['--assistant'], output: 'forced\ngate' },
  { scenario: 'forced', args: ['--assistant'], output: 'forced\nteam\nprompt' },
  { scenario: 'untrusted', args: ['--assistant'], output: 'forced\nAssistant mode disabled: directory is not trusted. Accept the trust dialog and restart.' },
  { scenario: 'teammate', args: [...settings, ...teammate], output: '' },
  { scenario: 'configured-missing', args: [...settings, ...teammate], output: '' },
])('assistant respects trust, entitlement and ownership for $scenario', async ({ scenario, args, output }) => {
  const result = await runCli(scenario, [...args, ...sdkArgs])
  expectUsage(result)
  expect(result.stderr).toBe(output)
})

test('a configured daemon hands its prompt, team and permission mode to the SDK', async () => {
  const result = await runCli('handoff', [
    ...settings, '--permission-mode', 'plan', '--append-system-prompt', 'original', ...sdkArgs,
  ])
  expect(result.code, result.stderr).toBe(0)
  expect(result.stderr).toBe('gate\nteam\nprompt\nactivation\nhandoff')
})

test('trusted project settings activate brief mode and hand the team to the REPL', async () => {
  const result = await runCli('project-repl', ['--bare', '--permission-mode', 'plan', '--append-system-prompt', 'original'])
  expect(result.code, result.stderr).toBe(0)
  expect(result.stderr).toBe('gate\nteam\nprompt\nactivation\nrepl')
})

test('untrusted project settings cannot activate the daemon or submit a prompt', async () => {
  const result = await runCli('project-untrusted', ['--bare', '-p', 'fixture'])
  expect(result.code, result.stderr).toBe(1)
  expect(result.stderr).toBe('Error: Assistant mode disabled: directory is not trusted. Accept the trust dialog and restart.')
  expect(result.stdout).toBe('')
})

test.each([
  { scenario: 'denied', args: settings, reason: 'Assistant mode is not enabled for this account.' },
  { scenario: 'untrusted', args: ['--assistant'], reason: 'directory is not trusted' },
  { scenario: 'bad-gate-result', args: settings, reason: 'Assistant mode is not enabled for this account.' },
])('a $scenario daemon cannot send its prompt through the ordinary CLI', async ({ scenario, args, reason }) => {
  const result = await runCli(scenario, [...args, '--bare', '-p', 'fixture'])
  expect(result.code, result.stderr).toBe(1)
  expect(result.stderr).toContain(reason)
  expect(result.stderr).not.toContain('ordinary send')
  expect(result.stdout).toBe('')
})

test('a usage control cannot authorize a later user turn after denial', async () => {
  const result = await runCli('denied-stream', [...settings, ...sdkArgs], true, usage + userTurn)
  expectUsage(result, 1)
  expect(result.stderr).toBe('gate\nError: Assistant mode is not enabled for this account.')
  expect(result.stdout.trim().split('\n')).toHaveLength(1)
})

test.each([
  { name: 'empty stream', input: '' },
  { name: 'user turn', input: userTurn },
  { name: 'mutating control', input: JSON.stringify({
    type: 'control_request', request_id: 'mode', request: { subtype: 'set_permission_mode', mode: 'plan' },
  }) },
])('denied daemon rejects $name before ordinary setup', async ({ input }) => {
  const result = await runCli('denied-stream', [...settings, ...sdkArgs], true, input)
  expect(result.code, result.stderr).toBe(1)
  expect(result.stderr).toBe('gate\nError: Assistant mode is not enabled for this account.')
  expect(result.stdout).toBe('')
})

test('a denied daemon reports only actual usage for legacy control request IDs', async () => {
  const input = '{"type":"keep_alive"}\r\n' + usage.trimEnd().replace('request_id', 'requestId')
  const result = await runCli('denied-stream', [...settings, ...sdkArgs], true, input)
  expectUsage(result)
  expect(result.stderr).toBe('gate')
})

test('failed forced activation exits before the gate or SDK', async () => {
  const result = await runCli('force-error', ['--assistant', ...sdkArgs])
  expect(result.code, result.stderr).toBe(1)
  expect(result.stderr).toBe('forced\nError: fixture force failure')
  expect(result.stdout).toBe('')
})

test.each([
  { scenario: 'mode-error', output: 'Error: fixture mode failure' },
  { scenario: 'gate-error', output: 'gate\nError: fixture gate failure' },
  { scenario: 'team-error', output: 'gate\nteam\nError: fixture team failure' },
  { scenario: 'bad-team', output: 'gate\nteam\nError: Invalid assistant team context.' },
  { scenario: 'prompt-error', output: 'gate\nteam\nprompt\nError: fixture prompt failure' },
  { scenario: 'bad-prompt', output: 'gate\nteam\nprompt\nError: Invalid assistant system prompt.' },
])('assistant reports $scenario without starting the ordinary SDK', async ({ scenario, output }) => {
  const result = await runCli(scenario, [...settings, ...sdkArgs])
  expect(result.code, result.stderr).toBe(1)
  expect(result.stderr).toBe(output)
  expect(result.stdout).toBe('')
})
