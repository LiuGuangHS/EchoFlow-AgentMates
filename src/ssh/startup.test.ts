import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../scripts/pr/test-environment.js'
import { SHOW_CURSOR } from '../ink/termio/dec.js'

async function runSSH(scenario: string, ...args: string[]) {
  const home = mkdtempSync(join(tmpdir(), 'cli-ssh-'))
  try {
    const cwd = join(home, 'project')
    mkdirSync(cwd)
    const stdout = Bun.file(join(home, 'stdout'))
    const stderr = Bun.file(join(home, 'stderr'))
    const child = Bun.spawn([
      process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
      '--feature=SSH_REMOTE', '--preload', join(import.meta.dir, '../../preload.ts'),
      '--preload', join(import.meta.dir, '__fixtures__/startup.ts'),
      join(import.meta.dir, '../entrypoints/cli.tsx'), 'ssh', ...args,
    ], {
      cwd,
      env: createSandboxedTestEnvironment(home, {
        PATH: process.env.PATH!,
        SSH_STARTUP_FIXTURE: scenario,
        CLAUDE_CODE_ENTRYPOINT: 'local-agent',
        CLAUDE_CODE_SIMPLE: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_TELEMETRY: '1',
        CI: '1',
      }),
      stdin: 'ignore', stdout, stderr, timeout: 15_000,
    })
    const code = await child.exited
    return { code, output: await stdout.text(), errors: (await stderr.text()).trim() }
  } finally {
    removeTestSandbox(home, 'cli-ssh')
  }
}

test('only SSH_REMOTE builds load the SSH factories', async () => {
  for (const enabled of [false, true]) {
    const build = await Bun.build({
      entrypoints: [join(import.meta.dir, '../main.tsx')],
      target: 'bun', external: ['*'], minify: { syntax: true },
      features: enabled ? ['SSH_REMOTE'] : [],
    })
    expect((await build.outputs[0].text()).includes('./ssh/runtime.js')).toBe(enabled)
  }
})

test.each([
  { args: ['--help'] },
  { args: ['fixture', '--help'] },
])('SSH help works without a runtime or a terminal for $args', async ({ args }) => {
  const result = await runSSH('non-tty', ...args)
  expect(result.code, result.errors).toBe(0)
  expect(result.output).toContain('ssh [options] <host> [dir]')
  expect(result.output).toContain('--local')
})

function expectCleanTerminal(output: string) {
  // The shared shutdown path restores terminal modes on a TTY.
  expect(output).toContain(SHOW_CURSOR)
  expect(Bun.stripANSI(output)).toBe('')
}

test.each([
  { scenario: 'non-tty', args: ['--local', '--permission-mode', 'plan', 'fixture', '/project', '-c', '--model=fixture'] },
  { scenario: 'tty', args: ['fixture', '--init-only'] },
  { scenario: 'tty', args: ['fixture', '--sdk-url=ws://fixture.invalid'] },
])('SSH rejects non-interactive $args before setup', async ({ scenario, args }) => {
  const result = await runSSH(scenario, ...args)
  expect(result.code, result.errors).toBe(1)
  expect(result.errors).toBe('Error: SSH requires an interactive terminal.')
  if (scenario === 'non-tty') expect(result.output).toBe('')
  else expectCleanTerminal(result.output)
})

test.each([
  { args: ['fixture', '--permission-mode=plan', '--resume', 'fixture-id', '-p'] },
  { args: ['fixture', '--permission-mode=plan', '--resume', 'fixture-id', '--print'] },
  { args: ['--print', 'fixture'] },
])('SSH rejects $args even when stdout is piped', async ({ args }) => {
  const result = await runSSH('non-tty', ...args)
  expect(result.code, result.errors).toBe(1)
  expect(result.errors).toBe('Error: headless (-p/--print) mode is not supported with claude ssh')
  expect(result.output).toBe('')
})

test.each([
  { scenario: 'stub', args: ['--local', '--permission-mode=plan', 'fixture', '/project'] },
  { scenario: 'stub', args: ['-c', '--model', 'fixture-model', 'fixture', '--dangerously-skip-permissions'] },
  { scenario: 'missing-local', args: ['--local', 'fixture'] },
  { scenario: 'missing-remote', args: ['fixture'] },
  { scenario: 'marked-manager', args: ['fixture'] },
  { scenario: 'missing-manager', args: ['fixture'] },
])('SSH refuses $scenario before ordinary setup for $args', async ({ scenario, args }) => {
  const result = await runSSH(scenario, ...args)
  expect(result.code, result.errors).toBe(1)
  expect(result.errors).toBe('Error: SSH is unavailable in this build.')
  expectCleanTerminal(result.output)
})

test('SSH passes only local proxy options and the session handle to the REPL', async () => {
  const result = await runSSH('local', '--local', 'fixture', '/project', '--permission-mode=plan')
  expect(result.code, result.errors).toBe(0)
  expect(result.errors).toBe('Starting local ssh-proxy test session...\nlocal\nrepl')
})

test('SSH forwards remote flags once and keeps bypass out of the local session', async () => {
  const result = await runSSH('remote', '-c', '--permission-mode', 'plan', 'fixture', '/project',
    '--resume', 'fixture-id', '--model=fixture-model', '--dangerously-skip-permissions')
  expect(result.code, result.errors).toBe(0)
  expect(result.errors).toBe('Connecting to fixture…\nremote\nrepl')
})

test('SSH factory failure exits without falling back to local execution', async () => {
  const result = await runSSH('failure', 'fixture')
  expect(result.code, result.errors).toBe(1)
  expect(result.errors).toBe('Connecting to fixture…\nremote\nfixture failure')
})
