import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../scripts/pr/test-environment.js'

const socket = ['--messaging-socket-path', 'fixture.sock']
const print = ['-p', '--no-session-persistence', '--verbose', '--output-format', 'stream-json', '--model', 'fixture-model']
const prompt = [...print, 'fixture prompt']
const user = {
  type: 'user', session_id: '', parent_tool_use_id: null, uuid: 'cd9bd534-126e-408b-989c-ee1b86c311a4',
  message: { role: 'user', content: 'fixture prompt' },
}
const usage = { type: 'control_request', request_id: 'usage', request: { subtype: 'get_session_usage' } }

// Bun folds feature() at load time. Keep the inbox, queue and model fixture
// private to a single real CLI invocation, including during local recovery.
async function runCli(
  scenario: string,
  args: string[],
  { enabled = true, recovery = false, input }: {
    enabled?: boolean
    recovery?: boolean
    input?: typeof user | typeof usage
  } = {},
) {
  const home = mkdtempSync(join(tmpdir(), 'uds-inbox-'))
  try {
    const cwd = join(home, 'project')
    mkdirSync(cwd)
    if (scenario === 'skill') {
      const dir = join(cwd, '.claude', 'skills', 'offline-review')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), '---\nname: offline-review\ndescription: Check local fixture files\n---\nReport LOCAL_REVIEW_MARKER.\n')
    }
    const stdout = Bun.file(join(home, 'stdout'))
    const stderr = Bun.file(join(home, 'stderr'))
    const child = Bun.spawn([
      process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
      ...(enabled ? ['--feature=UDS_INBOX'] : []),
      '--preload', join(import.meta.dir, '../../preload.ts'),
      '--preload', join(import.meta.dir, '__fixtures__/udsInbox.ts'),
      join(import.meta.dir, 'cli.tsx'), ...args, ...(input ? ['--input-format', 'stream-json'] : []),
    ], {
      cwd,
      env: createSandboxedTestEnvironment(home, {
        PATH: process.env.PATH!,
        UDS_INBOX_FIXTURE: scenario,
        // getSkillListingAttachments deliberately suppresses listings in test mode.
        ...(scenario === 'skill' && { NODE_ENV: 'production' }),
        CLAUDE_CODE_MESSAGING_SOCKET: join(home, 'inherited.sock'),
        ...(recovery && { CLAUDE_CODE_LOCAL_RECOVERY: '1' }),
        ANTHROPIC_API_KEY: 'offline-fixture',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
        CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '0',
        CLAUDE_CODE_MAX_RETRIES: '0',
        DISABLE_AUTOUPDATER: '1',
        DISABLE_TELEMETRY: '1',
        CI: '1',
      }),
      stdin: input ? Buffer.from(JSON.stringify(input) + '\n') : 'ignore',
      stdout, stderr, timeout: 15_000,
    })
    const code = await child.exited
    const errors = (await stderr.text()).trim()
    expect(errors).not.toContain('unexpected network request')
    expect(errors).not.toContain('unhandled')
    return { code, stdout: await stdout.text(), stderr: errors, cwd }
  } finally {
    removeTestSandbox(home, 'uds-inbox')
  }
}

type Result = Awaited<ReturnType<typeof runCli>>

function expectTurn(result: Result, socketPath?: string) {
  expect(result.code, result.stderr + result.stdout.slice(-650)).toBe(0)
  const frames = result.stdout.trim().split('\n').map(line => JSON.parse(line))
  const init = frames.filter(frame => frame.type === 'system' && frame.subtype === 'init')
  expect(init).toHaveLength(1)
  if (socketPath) expect(init[0].messaging_socket_path).toBe(socketPath)
  else expect(init[0]).not.toHaveProperty('messaging_socket_path')
  expect(frames.filter(frame => frame.type === 'result')).toMatchObject([
    { is_error: false, result: 'fixture reply' },
  ])
  return frames
}

function expectRejected(result: Result) {
  expect(result.code, result.stderr + result.stdout.slice(-650)).toBe(1)
  expect(result.stderr).toContain('Error: UDS messaging')
  expect(result.stderr).not.toContain('model')
  expect(result.stdout).toBe('')
}

test('the default build removes the inbox imports and CLI option', async () => {
  for (const enabled of [false, true]) {
    const build = await Bun.build({
      entrypoints: ['main.tsx', 'setup.ts', 'cli/print.ts', 'utils/messages/systemInit.ts']
        .map(path => join(import.meta.dir, '..', path)),
      target: 'bun', external: ['*'], minify: { syntax: true },
      features: enabled ? ['UDS_INBOX'] : [],
    })
    expect(build.outputs).toHaveLength(4)
    for (const output of build.outputs) {
      const code = await output.text()
      if (output.path.endsWith('main.js')) expect(code.includes('--messaging-socket-path')).toBe(enabled)
      if (output.path.endsWith('systemInit.js')) expect(code.includes('messaging_socket_path')).toBe(enabled)
      expect(/\/peerInbox\.js/.test(code), output.path).toBe(enabled)
    }
  }
})

test('disabled builds reject an explicit socket and keep normal SDK input', async () => {
  const rejected = await runCli('available', ['--bare', ...socket, ...prompt], { enabled: false })
  expect(rejected.code).toBe(1)
  expect(rejected.stderr).toContain("unknown option '--messaging-socket-path'")
  expect(rejected.stdout).toBe('')
  const result = await runCli('available', ['--bare', ...print], { enabled: false, input: user })
  expectTurn(result)
  expect(result.stderr).toBe('model')
})

test('help with an explicit socket does not start the inbox', async () => {
  const result = await runCli('available', [...socket, '--help'])
  expect(result.code).toBe(0)
  expect(result.stdout).toContain('--messaging-socket-path <path>')
  expect(result.stderr).toBe('')
})

test.each([false, true])('missing explicit inbox stops before replay or model, recovery=%j', async recovery => {
  const args = recovery ? prompt : ['-p', '--no-session-persistence', 'offline']
  const result = await runCli('shipped', ['--bare', ...socket, ...args], { recovery })
  expectRejected(result)
  expect(result.stderr).toBe('Error: UDS messaging is unavailable in this build.')
})

test.each(['marked', 'no-start', 'no-getter', 'no-listener'])('incomplete inbox %s fails before binding', async scenario => {
  const result = await runCli(scenario, ['--bare', ...socket, ...prompt])
  expectRejected(result)
  expect(result.stderr).toBe('Error: UDS messaging is unavailable in this build.')
})

test.each(['bind-error', 'read-error', 'unbound', 'foreign', 'listen-error', 'replaced'])(
  'recovery rejects %s before a user acknowledgement or model turn', async scenario => {
    const result = await runCli(scenario, ['--bare', ...socket, ...print], { recovery: true, input: user })
    expectRejected(result)
    expect(result.stderr).toStartWith('start fixture.sock true\n')
  },
)

test('completing setup without a binding cannot authorize SDK replay', async () => {
  const result = await runCli('skipped', ['--bare', ...socket, ...print], { input: user })
  expectRejected(result)
  expect(result.stderr).toStartWith('skipped\n')
})

test('a listener failing during registration cannot dispatch its pending wakeup', async () => {
  const result = await runCli('wake-error', ['--bare', ...socket, ...print], { recovery: true, input: usage })
  expectRejected(result)
  expect(result.stderr).toStartWith('start fixture.sock true\nlisten\n')
})

test('an empty explicit address cannot activate a default inbox', async () => {
  const result = await runCli('available', ['--bare', '--messaging-socket-path=', ...prompt])
  expectRejected(result)
  expect(result.stderr).not.toContain('start')
})

test.each([
  { scenario: 'available', recovery: false },
  { scenario: 'available', recovery: true },
  { scenario: 'absolute', recovery: true },
  { scenario: 'explicit-only', recovery: false },
])('explicit $scenario inbox binds before SDK replay, recovery=$recovery', async ({ scenario, recovery }) => {
  const result = await runCli(scenario, ['--bare', ...socket, ...print], { recovery, input: user })
  const frames = expectTurn(result, scenario === 'absolute' ? join(result.cwd, 'fixture.sock') : 'fixture.sock')
  expect(result.stderr).toBe('start fixture.sock true\nlisten\nmodel')
  expect(frames.filter(frame => frame.type === 'user')).toMatchObject([
    { uuid: user.uuid, isReplay: true, message: user.message },
  ])
})

test.each([
  { scenario: 'shipped', args: [], recovery: false },
  { scenario: 'marked', args: [], recovery: false },
  { scenario: 'foreign', args: ['--bare'], recovery: false },
  { scenario: 'foreign', args: [], recovery: true },
])('no implicit inbox for $scenario $args, recovery=$recovery', async ({ scenario, args, recovery }) => {
  const result = await runCli(scenario, [...args, ...prompt], { recovery })
  const frames = expectTurn(result)
  expect(frames.some(frame => frame.type === 'user')).toBe(false)
  expect(result.stderr).toBe('model')
})

test('an auto-bound socket is advertised without enabling SDK replay', async () => {
  const result = await runCli('available', prompt)
  const frames = expectTurn(result, 'default.sock')
  expect(result.stderr).toBe('default\nstart default.sock false\nlisten\nmodel')
  expect(frames.some(frame => frame.type === 'user')).toBe(false)
})

test('an explicit inbox keeps non-streaming JSON free of implicit replay', async () => {
  const result = await runCli('available', [
    '--bare', ...socket, '-p', '--verbose', '--output-format', 'json', '--no-session-persistence', 'fixture prompt',
  ])
  expect(result.code, result.stderr).toBe(0)
  const frames = JSON.parse(result.stdout)
  expect(frames.find((frame: { subtype: string }) => frame.subtype === 'init').messaging_socket_path).toBe('fixture.sock')
  expect(frames.some((frame: { type: string }) => frame.type === 'user')).toBe(false)
  expect(result.stderr).toBe('start fixture.sock true\nlisten\nmodel')
})

test.each(['bind-error', 'unbound', 'listen-error'])('a passive %s leaves ordinary print usable', async scenario => {
  const result = await runCli(scenario, prompt)
  const frames = expectTurn(result)
  expect(frames.some(frame => frame.type === 'user')).toBe(false)
  const listener = scenario === 'listen-error' ? 'listen\n' : ''
  expect(result.stderr).toBe('default\nstart default.sock false\n' + listener + 'model')
})

test('explicit SDK replay is independent of the optional inbox', async () => {
  const result = await runCli('shipped', ['--bare', '--replay-user-messages', ...print], { input: user })
  expect(expectTurn(result).filter(frame => frame.type === 'user')).toMatchObject([
    { uuid: user.uuid, isReplay: true },
  ])
  expect(result.stderr).toBe('model')
})

test('a bound inbox wakes the real SDK queue once without a stdin user turn', async () => {
  const result = await runCli('wake', ['--bare', ...socket, ...print], { input: usage })
  const frames = expectTurn(result, 'fixture.sock')
  expect(frames.filter(frame => frame.type === 'user')).toMatchObject([
    { uuid: '720b0149-5915-43b0-a19e-3de84048b4fe', isReplay: true, message: { content: 'from inbox' } },
  ])
  expect(result.stderr).toBe('start fixture.sock true\nlisten\nmodel')
})

test('the shipped UDS stub preserves ordinary skill listing and execution', async () => {
  const result = await runCli('skill', [...prompt, '--allowedTools', 'Skill(offline-review)', '--max-turns', '3'])
  const frames = expectTurn(result)
  expect(frames.find(frame => frame.subtype === 'init').skills).toContain('offline-review')
  expect(result.stderr).toBe('model\nmodel')
})
