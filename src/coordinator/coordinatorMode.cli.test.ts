import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../scripts/pr/test-environment.js'
import { cursorForward } from '../ink/termio/csi.js'
import { buildEchoFlowOwnershipMarker } from '../utils/echoFlowConfigRoot.js'
import { sanitizePath } from '../utils/sessionStoragePortable.js'
import { CoordinatorUnavailableError } from './coordinatorMode.js'

const unavailable = new CoordinatorUnavailableError().message
const usage = JSON.stringify({
  type: 'control_request', request_id: 'usage', request: { subtype: 'get_session_usage' },
}) + '\n'

function writeHistory(config: string, cwd: string, mode: 'normal' | 'coordinator') {
  const sessionId = crypto.randomUUID()
  const archive = join(config, 'projects', sanitizePath(cwd))
  const path = join(archive, sessionId + '.jsonl')
  mkdirSync(archive, { recursive: true })
  writeFileSync(join(config, 'app.json'), JSON.stringify(buildEchoFlowOwnershipMarker()))
  const common = {
    sessionId, cwd, timestamp: new Date().toISOString(), isSidechain: false,
    version: '9.9.9', userType: 'external',
  }
  const uuid = crypto.randomUUID()
  const transcript = [
    { ...common, uuid, parentUuid: null, type: 'user', message: { role: 'user', content: 'Stored prompt' } },
    { ...common, uuid: crypto.randomUUID(), parentUuid: uuid, type: 'assistant', message: {
      id: 'msg_saved', role: 'assistant', model: 'fixture', content: [{ type: 'text', text: 'Stored answer' }],
      stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 },
    } },
    { type: 'mode', sessionId, mode },
  ].map(row => JSON.stringify(row)).join('\n') + '\n'
  writeFileSync(path, transcript)
  return { sessionId, path, transcript }
}

async function runCli(
  scenario: 'explicit' | 'lean' | 'disabled' | 'opt-out' | 'continue' | 'uuid' | 'file' | 'normal',
  format: 'stream-json' | 'text' | 'interactive' = 'stream-json',
) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'coordinator-cli-')))
  try {
    const cwd = join(home, 'project')
    mkdirSync(cwd)
    const explicit = ['explicit', 'lean', 'disabled', 'opt-out'].includes(scenario)
    const env = createSandboxedTestEnvironment(home, {
      PATH: process.env.PATH ?? '',
      CI: '1', DISABLE_TELEMETRY: '1',
      ...(scenario === 'lean' ? {} : { CLAUDE_CODE_SIMPLE: '1' }),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      ANTHROPIC_API_KEY: 'offline-fixture',
      ...(format === 'interactive' ? { COORDINATOR_INTERACTIVE_FIXTURE: '1' } : {}),
      ...(explicit ? { CLAUDE_CODE_COORDINATOR_MODE: '1' } : {}),
      ...(scenario === 'opt-out' ? { CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: '1' } : {}),
    })
    const args = scenario === 'lean' ? ['--agent-profile', 'lean'] : ['--bare']
    if (format !== 'interactive') args.push('-p', '--no-session-persistence')
    else if (scenario === 'normal') args.push('--fork-session')
    if (format === 'stream-json') {
      args.push('--verbose', '--input-format', format, '--output-format', format)
    }
    const history = explicit ? null : writeHistory(
      env.CLAUDE_CONFIG_DIR, cwd, scenario === 'normal' ? 'normal' : 'coordinator',
    )
    if (history) {
      if (scenario === 'continue') args.push('--continue')
      else args.push('--resume', scenario === 'file' ? history.path : history.sessionId)
    }

    const stdout = Bun.file(join(home, 'stdout'))
    const stderr = Bun.file(join(home, 'stderr'))
    const child = Bun.spawn([
      process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
      ...(scenario === 'disabled' ? [] : ['--feature=COORDINATOR_MODE']),
      '--preload', join(import.meta.dir, '../../preload.ts'),
      '--preload', join(import.meta.dir, '__fixtures__/coordinatorMode.cli.ts'),
      join(import.meta.dir, '../entrypoints/cli.tsx'), ...args,
    ], {
      cwd, env, stdin: format === 'stream-json' ? Buffer.from(usage) : 'ignore',
      stdout, stderr, timeout: 12_000, killSignal: 'SIGKILL',
    })
    const code = await child.exited
    if (history) expect(readFileSync(history.path, 'utf8')).toBe(history.transcript)
    return { code, stderr: await stderr.text(), stdout: await stdout.text() }
  } finally {
    removeTestSandbox(home, 'coordinator-cli')
  }
}

test('explicit coordinator startup fails before accepting SDK control requests', async () => {
  const result = await runCli('explicit')
  expect(result).toEqual({ code: 1, stderr: `Error: ${unavailable}\n`, stdout: '' })
}, 18_000)

test('the explicit lean conflict is reported before worker availability', async () => {
  const result = await runCli('lean')
  expect(result).toEqual({
    code: 1, stdout: '',
    stderr: 'Error: --agent-profile lean cannot be combined with CLAUDE_CODE_SIMPLE or CLAUDE_CODE_COORDINATOR_MODE.\n',
  })
}, 18_000)

test.each(['continue', 'uuid', 'file'] as const)('coordinator history via %s produces one SDK load error', async scenario => {
  const { code, stderr, stdout } = await runCli(scenario)
  expect(code, stderr + stdout).toBe(1)
  expect(stderr).toBe('')
  const action = scenario === 'continue' ? 'continue' : 'resume'
  const event = JSON.parse(stdout)
  expect(event).toMatchObject({
    type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0,
  })
  expect(event.errors).toEqual([`Failed to ${action} session: ${unavailable}`])
  expect(event.modelUsage).toEqual({})
}, 18_000)

test('plain --continue reports the missing worker to stderr', async () => {
  const result = await runCli('continue', 'text')
  expect(result).toEqual({ code: 1, stderr: `Failed to continue session: ${unavailable}\n`, stdout: '' })
}, 18_000)

test.each(['continue', 'uuid'] as const)('interactive %s reports the worker error before clearing pending permissions', async scenario => {
  const { code, stderr, stdout } = await runCli(scenario, 'interactive')
  expect(code, stderr).toBe(1)
  expect(stderr).toBe('')
  const screen = Bun.stripANSI(stdout.replaceAll(cursorForward(), ' '))
  expect(screen.replace(/\s+/g, ' ').trim()).toBe(unavailable)
}, 18_000)

test('a normal interactive fork clears pending permissions before handing off to the REPL', async () => {
  const { code, stderr } = await runCli('normal', 'interactive')
  expect(code, stderr).toBe(0)
  expect(stderr).toBe('Launched with 2 messages\n')
}, 18_000)

test.each(['normal', 'opt-out', 'disabled'] as const)('%s accepts SDK usage requests without a turn', async scenario => {
  const { code, stderr, stdout } = await runCli(scenario)
  expect(code, stderr + stdout).toBe(0)
  expect(stderr).toBe('')
  expect(JSON.parse(stdout)).toMatchObject({
    type: 'control_response', response: {
      request_id: 'usage', subtype: 'success',
      response: { totalInputTokens: 0, totalOutputTokens: 0, models: [] },
    },
  })
}, 18_000)
