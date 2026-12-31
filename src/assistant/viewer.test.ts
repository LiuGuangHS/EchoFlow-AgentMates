import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../scripts/pr/test-environment.js'
import { cursorForward } from '../ink/termio/csi.js'

async function runViewer(scenario: string, ...args: string[]) {
  const home = mkdtempSync(join(tmpdir(), 'assistant-viewer-'))
  try {
    const cwd = join(home, 'project')
    mkdirSync(cwd)
    const stdout = Bun.file(join(home, 'stdout'))
    const stderr = Bun.file(join(home, 'stderr'))
    const child = Bun.spawn([
      process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
      '--feature=KAIROS', '--preload', join(import.meta.dir, '../../preload.ts'),
      '--preload', join(import.meta.dir, '__fixtures__/viewer.ts'),
      join(import.meta.dir, '../entrypoints/cli.tsx'), 'assistant', ...args,
    ], {
      cwd,
      env: createSandboxedTestEnvironment(home, {
        PATH: process.env.PATH!,
        ASSISTANT_VIEWER_FIXTURE: scenario,
        CLAUDE_CODE_ENTRYPOINT: 'local-agent',
        CLAUDE_CODE_SIMPLE: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_TELEMETRY: '1',
        CI: '1',
      }),
      stdin: 'ignore', stdout, stderr, timeout: 15_000,
    })
    const code = await child.exited
    return { code, output: await stdout.text(), events: (await stderr.text()).trim() }
  } finally {
    removeTestSandbox(home, 'assistant-viewer')
  }
}

test('viewer discovery is only included in KAIROS builds', async () => {
  for (const enabled of [false, true]) {
    const build = await Bun.build({
      entrypoints: [join(import.meta.dir, '../main.tsx')],
      target: 'bun', external: ['*'], minify: { syntax: true },
      features: enabled ? ['KAIROS'] : [],
    })
    expect((await build.outputs[0].text()).includes('./assistant/viewer.js')).toBe(enabled)
  }
})

test.each([
  { args: ['--help'] },
  { args: ['session_explicit', '--help'] },
])('viewer help needs no discovery or terminal for $args', async ({ args }) => {
  const result = await runViewer('missing', ...args)
  expect(result.code, result.events).toBe(0)
  expect(result.output).toContain('assistant [options] [sessionId]')
})

test.each(['missing', 'marked'])('viewer refuses %s discovery before setup', async scenario => {
  const result = await runViewer(scenario)
  expect(result.code, result.events).toBe(1)
  expect(result.events).toBe('Error: Assistant session discovery is unavailable in this build.')
  expect(result.output).toBe('')
})

test.each([
  { args: [] },
  { args: ['session_explicit'] },
  { args: ['session_explicit', '--bare', '-p', '--input-format', 'stream-json', '--output-format', 'stream-json'] },
  { args: ['--print'] },
])('viewer refuses headless $args before discovery or local execution', async ({ args }) => {
  const result = await runViewer('headless', ...args)
  expect(result.code, result.events).toBe(1)
  expect(result.events).toBe('Error: Assistant viewer requires an interactive terminal.')
  expect(result.output).toBe('')
})

test.each([
  { scenario: 'id', events: 'refresh\norg\nviewer session_explicit' },
  { scenario: 'one', events: 'discover\nrefresh\norg\nviewer session_first' },
  { scenario: 'many', events: 'discover\nchooser\nrefresh\norg\nviewer session_second' },
  { scenario: 'cancel', events: 'discover\nchooser' },
  { scenario: 'empty', events: 'discover\nwizard' },
])('viewer routes $scenario without starting a daemon', async ({ scenario, events }) => {
  const result = await runViewer(scenario, ...(scenario === 'id' ? ['session_explicit'] : []))
  expect(result.code, result.events).toBe(0)
  expect(result.events).toBe(events)
})

test.each([
  { scenario: 'invalid', error: 'Failed to discover sessions: Invalid assistant session list.' },
  { scenario: 'non-array', error: 'Failed to discover sessions: Invalid assistant session list.' },
  { scenario: 'rejected', error: 'Failed to discover sessions: fixture failure' },
  { scenario: 'missing-chooser', error: 'Assistant session chooser is unavailable in this build.' },
  { scenario: 'empty-missing', error: 'Assistant installation failed: Assistant installation wizard is unavailable in this build.' },
  { scenario: 'empty-error', error: 'wizard\nAssistant installation failed: Installation failed: fixture error' },
])('viewer stops before OAuth on $scenario', async ({ scenario, error }) => {
  const result = await runViewer(scenario)
  expect(result.code, result.events).toBe(1)
  expect(result.events).toBe('discover\n' + error)
})

test('installation reports the selected directory and exits before OAuth', async () => {
  const result = await runViewer('empty-success')
  expect(result.code, result.events).toBe(0)
  expect(result.events).toBe('discover\nwizard')
  const screen = Bun.stripANSI(result.output.replaceAll(cursorForward(), ' '))
  expect(screen).toContain('Assistant installed in fixture-selected.')
})

test.each([
  { scenario: 'no-auth', error: 'Claude Code web sessions require authentication' },
  { scenario: 'refresh-error', error: 'fixture refresh failure' },
])('explicit viewer requires OAuth on $scenario', async ({ scenario, error }) => {
  const result = await runViewer(scenario, 'session_explicit')
  expect(result.code, result.events).toBe(1)
  expect(result.events).toStartWith('refresh\nError: ' + error)
  expect(result.events).not.toContain('viewer ')
})
