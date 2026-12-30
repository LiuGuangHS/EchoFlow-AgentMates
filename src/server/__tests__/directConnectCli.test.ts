import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createSandboxedTestEnvironment,
  removeTestSandbox,
} from '../../../scripts/pr/test-environment.js'

async function runCli(mode: string, ...args: string[]) {
  const home = mkdtempSync(join(tmpdir(), 'direct-connect-server-'))
  try {
    const cwd = join(home, 'project')
    mkdirSync(cwd)
    const stdout = Bun.file(join(home, 'stdout'))
    const stderr = Bun.file(join(home, 'stderr'))
    const child = Bun.spawn([
      process.execPath, '--no-env-file', '--no-install',
      '--feature=TRANSCRIPT_CLASSIFIER', '--feature=DIRECT_CONNECT',
      '--preload', join(import.meta.dir, '../../../preload.ts'),
      '--preload', join(import.meta.dir, 'fixtures/directConnect.ts'),
      join(import.meta.dir, '../../entrypoints/cli.tsx'), ...args,
    ], {
      cwd,
      env: createSandboxedTestEnvironment(home, {
        PATH: process.env.PATH ?? '',
        DIRECT_CONNECT_FIXTURE: mode,
        ...(mode === 'interactive' ? {} : { ANTHROPIC_API_KEY: 'offline-fixture' }),
        CLAUDE_CODE_SIMPLE: '1',
        CLAUDE_CODE_ENTRYPOINT: 'local-agent',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_TELEMETRY: '1',
        CI: '1',
      }),
      stdin: 'ignore', stdout, stderr, timeout: 15_000,
    })
    const code = await child.exited
    const [output, errors] = await Promise.all([stdout.text(), stderr.text()])
    expect(output + errors).not.toContain('fixture-secret')
    expect(output + errors).not.toContain('fixture-token')
    return { code, output, events: errors ? errors.trimEnd().split(/\r?\n/) : [] }
  } finally {
    removeTestSandbox(home, 'direct-connect-server')
  }
}

test('Direct Connect imports are removed from the default CLI build', async () => {
  for (const enabled of [false, true]) {
    const build = await Bun.build({
      entrypoints: [join(import.meta.dir, '../../main.tsx')],
      target: 'bun', external: ['*'], minify: { syntax: true },
      features: enabled ? ['DIRECT_CONNECT'] : [],
    })
    const code = await build.outputs[0].text()
    for (const path of ['./server/directConnectRuntime.js', './server/directConnectServer.js']) {
      expect(code.includes(path), path).toBe(enabled)
    }
  }
})

const url = 'cc://offline/fixture-secret'
const unixUrl = 'cc+unix://fixture-secret'

test.each([
  { mode: 'missing', args: [url], reason: 'Direct Connect is unavailable' },
  { mode: 'missing', args: [unixUrl, '-p'], reason: 'Direct Connect is unavailable' },
  { mode: 'missing', args: ['--system-prompt', '--help', '-p', url], reason: 'Direct Connect is unavailable' },
  { mode: 'marked-parser', args: [url], reason: 'Direct Connect is unavailable' },
  { mode: 'incomplete-parser', args: [url], reason: 'Direct Connect is unavailable' },
  { mode: 'invalid', args: [url, '-p'], reason: 'Invalid Direct Connect URL' },
  { mode: 'invalid-result', args: [url, '-p'], reason: 'Invalid Direct Connect URL' },
  { mode: 'no-runner', args: [url, '-p', 'hello'], reason: 'Direct Connect print mode is unavailable' },
  { mode: 'marked-runner', args: [url, '-p'], reason: 'Direct Connect print mode is unavailable' },
  { mode: 'incomplete-runner', args: [url, '-p'], reason: 'Direct Connect print mode is unavailable' },
  { mode: 'non-tty', args: [url], reason: 'interactive terminal' },
  { mode: 'tty', args: [url, '--init-only'], reason: 'Direct Connect cannot be combined' },
  { mode: 'tty', args: [url, '--sdk-url=ws://sdk.invalid'], reason: 'Direct Connect cannot be combined' },
  { mode: 'tty', args: ['--continue', url], reason: 'Direct Connect cannot be combined' },
  { mode: 'tty', args: [url, unixUrl], reason: 'Direct Connect cannot be combined' },
  { mode: 'tty', args: [url, '--maintenance'], reason: 'Direct Connect cannot be combined' },
])('$mode rejects $args before local startup or session creation', async ({ mode, args, reason }) => {
  const { code, events, output } = await runCli(mode, ...args)
  expect(code, events.join('\n')).toBe(1)
  expect(events).toEqual([expect.stringContaining(reason)])
  expect(Bun.stripANSI(output)).toBe('')
}, 20_000)

test.each([
  { mode: 'print', args: [url, '--dangerously-skip-permissions', '-p', 'hello', '--output-format', 'json'], bypass: true },
  { mode: 'print', args: ['open', url, '--print=hello', '--output-format', 'json'], bypass: false },
  { mode: 'print', args: ['--dangerously-skip-permissions', '--output-format', 'json', '-p', 'hello', url], bypass: true },
  { mode: 'print-empty', args: [unixUrl, '--print'], bypass: false },
  { mode: 'interactive', args: [url, '--dangerously-skip-permissions'], bypass: true },
  { mode: 'interactive', args: [url, '--system-prompt', '--dangerously-skip-permissions'], bypass: false },
])('$mode dispatches one session with the remote cwd for $args', async ({ mode, args, bypass }) => {
  const { code, events } = await runCli(mode, ...args)
  expect(code, events.join('\n')).toBe(0)
  expect(events).toEqual(['connected ' + mode + (bypass ? ' with remote bypass' : '')])
}, 20_000)

test('Direct Connect help works without loading the parser', async () => {
  const { code, output, events } = await runCli('missing', url, '--help')
  expect(code, events.join('\n')).toBe(0)
  expect(output).toContain('--print')
  expect(events).toEqual([])
}, 20_000)

test('SDK print without a Direct Connect target still uses the SDK runner', async () => {
  const { code, events } = await runCli('sdk', '-p', '--sdk-url', 'ws://sdk.invalid')
  expect(code, events.join('\n')).toBe(0)
  expect(events).toEqual(['sdk'])
}, 20_000)

function runServer(mode: string, ...args: string[]) {
  return runCli('server-' + mode, 'server', ...args)
}

test('server help stays available without a backend', async () => {
  const { code, output, events } = await runServer('missing', '--help')
  expect(code, events.join('\n')).toBe(0)
  expect(output).toContain('--max-sessions')
  expect(events).toEqual([])
}, 20_000)

test.each(['missing', 'marked', 'incomplete'])('%s server fails before probing or listening', async scenario => {
  const { code, output, events } = await runServer(scenario)
  expect(code, events.join('\n')).toBe(1)
  expect(output).toBe('')
  expect(events).toEqual(['Error: Session server is unavailable in this build.'])
}, 20_000)

test('an existing server is left in place', async () => {
  const { code, events } = await runServer('occupied')
  expect(code).toBe(1)
  expect(events).toEqual(['probe', expect.stringContaining('already running (pid 27) at http://127.0.0.1:8080')])
}, 20_000)

test('SIGINT during the probe prevents a late listener from starting', async () => {
  const { code, events } = await runServer('interrupted-probe')
  expect(code).toBe(0)
  expect(events).toEqual(['probe'])
}, 20_000)

const listening = ['probe', 'backend', 'listen 127.0.0.1']
const publishing = [...listening, 'banner 8080', 'lock http://127.0.0.1:8080']

test('listener failure destroys the manager without touching the lock', async () => {
  const { code, events } = await runServer('listen-error', '--host', '127.0.0.1')
  expect(code).toBe(1)
  expect(events).toEqual([...listening, 'destroy', 'Error: listen failed'])
}, 20_000)

test('lock failure closes the listener and sessions without unlocking', async () => {
  const { code, events } = await runServer('lock-error', '--host', '127.0.0.1')
  expect(code).toBe(1)
  expect(events).toEqual([...publishing, 'stop true', 'destroy', 'Error: lock failed'])
}, 20_000)

test.each(['running', 'publishing'])('SIGINT while %s waits for publication and unlocks once', async scenario => {
  const { code, events } = await runServer(scenario, '--host', '127.0.0.1')
  expect(code, events.join('\n')).toBe(0)
  expect(events).toEqual([
    ...publishing, 'stop true', 'destroy',
    ...(scenario === 'publishing' ? ['published'] : []), 'unlock',
  ])
}, 20_000)

test('SIGTERM cleans up a Unix listener using the supplied auth and session options', async () => {
  const { code, events } = await runServer('unix', '--unix', '/fixture/socket',
    '--auth-token', 'fixture-secret', '--workspace', '/fixture/work', '--idle-timeout', '0', '--max-sessions', '4')
  expect(code, events.join('\n')).toBe(143)
  expect(events).toEqual([
    'probe', 'backend', 'listen 0.0.0.0', 'banner 8080', 'lock unix:/fixture/socket',
    'stop true', 'destroy', 'unlock',
  ])
}, 20_000)

test.each(['missing-port', 'zero-port'])('TCP port 0 with %s closes before banner and lock publication', async mode => {
  const { code, events } = await runServer(mode, '--host', '127.0.0.1', '--port', '0')
  expect(code).toBe(1)
  expect(events).toEqual([...listening, 'stop true', 'destroy', 'Error: Session server did not report a valid TCP port.'])
}, 20_000)

test('a Unix listener can publish its socket without a TCP port', async () => {
  const { code, events } = await runServer('unix-no-port', '--unix', '/fixture/socket',
    '--auth-token', 'fixture-secret', '--workspace', '/fixture/work', '--idle-timeout', '0', '--max-sessions', '4')
  expect(code, events.join('\n')).toBe(143)
  expect(events).toEqual([
    'probe', 'backend', 'listen 0.0.0.0', 'banner 0', 'lock unix:/fixture/socket',
    'stop true', 'destroy', 'unlock',
  ])
}, 20_000)
