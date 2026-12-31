import { expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../../scripts/pr/test-environment.js'
import { CLAUDE_IN_CHROME_SKILL_HINT } from './prompt.js'

// Exercise Commander, Chrome setup, the bundled skill registry and the prompt
// handed to the REPL or print path in a fresh CLI process for each case.
async function start({
  args = [], env, config, installed = true, rollout = true, subscriber = true, recheck = false,
}: {
  args?: readonly string[]
  env?: string
  config?: boolean
  installed?: boolean
  rollout?: boolean
  subscriber?: boolean
  recheck?: boolean
}) {
  const home = mkdtempSync(join(tmpdir(), 'chrome-preference-'))
  try {
    const result = Bun.file(join(home, 'result'))
    const stderr = Bun.file(join(home, 'stderr'))
    const child = Bun.spawn([
      process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
      '--preload', join(import.meta.dir, '../../../preload.ts'),
      '--preload', join(import.meta.dir, '__fixtures__/setup.ts'),
      join(import.meta.dir, '../../entrypoints/cli.tsx'),
      '--no-computer-use', '--strict-mcp-config', '--append-system-prompt', 'original', ...args,
    ], {
      cwd: home,
      env: createSandboxedTestEnvironment(home, {
        PATH: process.env.PATH!,
        CHROME_SETUP_FIXTURE: JSON.stringify({ config, installed, rollout, subscriber, recheck }),
        ...(env !== undefined && { CLAUDE_CODE_ENABLE_CFC: env }),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_TELEMETRY: '1',
        CI: '1',
      }),
      stdin: 'ignore', stdout: 'ignore', stderr, timeout: 15_000,
    })
    const code = await child.exited
    const errors = await stderr.text()
    expect(code, errors).toBe(0)
    expect(await result.exists(), errors).toBe(true)
    return await result.json()
  } finally {
    removeTestSandbox(home, 'chrome-preference')
  }
}

const off = { setup: 0, server: false, skill: false, prompt: 'original' }
const enabled = { setup: 1, server: true, prompt: 'explicit Chrome\n\noriginal' }

test.each([
  { name: 'standalone --no-chrome', args: ['--no-chrome'] },
  { name: 'CLI', args: ['--no-chrome'], env: '1', config: true },
  { name: 'last CLI flag', args: ['--chrome', '--no-chrome'], subscriber: false },
  { name: 'environment', env: '0', config: true },
  { name: 'false', env: 'false' },
  { name: 'no', env: 'NO' },
  { name: 'off', env: ' Off ' },
  { name: 'configuration', config: false },
  { name: 'configuration with an unrecognized environment value', config: false, env: 'default' },
])('$name opt-out blocks auto setup, recommendation and skill registration', async options => {
  expect(await start(options)).toMatchObject({ ...off, scans: 0, notices: [] })
})

test.each([
  { name: 'CLI', args: ['--chrome'], env: 'off', config: false },
  { name: 'last CLI flag', args: ['--no-chrome', '--chrome'] },
  { name: 'environment', env: 'yes', config: false },
  { name: 'configuration', config: true },
  { name: 'configuration with an empty environment value', env: '', config: true },
])('$name opt-in retains explicit setup and prompt order', async options => {
  expect(await start(options)).toMatchObject(enabled)
})

test('an unset preference keeps automatic setup behind extension detection and rollout', async () => {
  expect(await start({})).toMatchObject({
    setup: 1, server: true, skill: true, scans: 1,
    prompt: 'original\n\n' + CLAUDE_IN_CHROME_SKILL_HINT,
  })
})

test('the subscription notice follows the final --chrome flag', async () => {
  expect(await start({ args: ['--no-chrome', '--chrome'], subscriber: false, rollout: false }))
    .toMatchObject({ ...off, notices: ['chrome-requires-subscription'] })
})

test('an already registered skill rechecks opt-outs and interactive state before using the cache', async () => {
  expect(await start({ recheck: true })).toMatchObject({
    scans: 1,
    rechecked: { cli: false, env: false, config: false, print: false, restored: true },
  })
})

test.each([
  { name: 'missing extension', installed: false },
  { name: 'rollout off', rollout: false },
  { name: 'unsubscribed and rollout off', args: ['--chrome'], subscriber: false, rollout: false },
])('$name keeps automatic setup inactive', async options => {
  expect(await start(options)).toMatchObject(off)
})

test.each([
  { name: 'default', args: ['--print'] },
  { name: 'environment', args: ['--print'], env: 'on' },
  { name: 'configuration', args: ['--print'], config: true },
  { name: 'lean', args: ['--print', '--agent-profile', 'lean'], env: 'on' },
])('non-interactive $name skips implicit Chrome setup', async options => {
  expect(await start(options)).toMatchObject({ ...off, scans: 0 })
})

test('an explicit --chrome still works in print mode', async () => {
  expect(await start({ args: ['--print', '--chrome'], env: '0', config: false }))
    .toMatchObject({ ...enabled, skill: false, scans: 0 })
})
