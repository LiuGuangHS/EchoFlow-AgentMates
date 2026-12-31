import '../../preload.ts'
import { beforeAll, expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../scripts/pr/test-environment.js'

const src = join(import.meta.dir, '..')
const entrypoint = join(import.meta.dir, 'cli.tsx')
const background = { flag: 'BG_SESSIONS', module: 'cli/bg.ts', capability: 'Background session support' }
const templates = {
  flag: 'TEMPLATES', module: 'cli/handlers/templateJobs.ts', handler: 'templatesMain', capability: 'Template job support',
}
const commands = [
  {
    flag: 'DAEMON', module: 'daemon/workerRegistry.ts', handler: 'runDaemonWorker', capability: 'Daemon worker',
    args: ['--daemon-worker', 'assistant', 'extra'], forwarded: 'assistant',
  },
  {
    flag: 'DAEMON', module: 'daemon/main.ts', handler: 'daemonMain', capability: 'Daemon',
    args: ['daemon', 'status', '--json'], forwarded: ['status', '--json'],
  },
  { ...background, handler: 'psHandler', args: ['ps', '--all'], forwarded: ['--all'] },
  ...['logs', 'attach', 'kill'].map(command => ({
    ...background, handler: command + 'Handler', args: [command, 'session-id', 'extra'], forwarded: 'session-id',
  })),
  ...['--bg', '--background'].map(flag => {
    const args = ['-p', 'private prompt', flag]
    return { ...background, handler: 'handleBgFlag', args, forwarded: args }
  }),
  ...['new', 'list', 'reply'].map(command => {
    const args = [command, 'job-id']
    return { ...templates, args, forwarded: args }
  }),
  {
    flag: 'BYOC_ENVIRONMENT_RUNNER', module: 'environment-runner/main.ts',
    handler: 'environmentRunnerMain', capability: 'Environment runner',
    args: ['environment-runner', '--pool', 'one'], forwarded: ['--pool', 'one'],
  },
  {
    flag: 'SELF_HOSTED_RUNNER', module: 'self-hosted-runner/main.ts',
    handler: 'selfHostedRunnerMain', capability: 'Self-hosted runner',
    args: ['self-hosted-runner', '--pool', 'two'], forwarded: ['--pool', 'two'],
  },
]

let runOptionalCommand: typeof import('./cli.js').runOptionalCommand

beforeAll(async () => {
  // The sidecars start the CLI by importing it. Use its version path so the
  // in-process dispatch checks never open a project or acquire storage.
  const argv = process.argv
  const pin = process.env.COREPACK_ENABLE_AUTO_PIN
  const options = process.env.NODE_OPTIONS
  using version = spyOn(console, 'log').mockImplementation(() => {})
  try {
    process.argv = [process.execPath, entrypoint, '--version']
    const cli = await import('./cli.js')
    expect(version.mock.calls).toEqual([[`${MACRO.VERSION} (EchoFlow AgentMates)`]])
    runOptionalCommand = cli.runOptionalCommand
  } finally {
    process.argv = argv
    if (pin === undefined) delete process.env.COREPACK_ENABLE_AUTO_PIN
    else process.env.COREPACK_ENABLE_AUTO_PIN = pin
    if (options === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = options
  }
})

test('a marked module cannot access its placeholder getter or leak the argument', async () => {
  const previous = process.exitCode
  using stderr = spyOn(process.stderr, 'write').mockReturnValue(true)
  const placeholder = {
    __stubMissing: true as const,
    get logsHandler(): never { throw new Error('Unexpected placeholder access') },
  }
  try {
    expect(await runOptionalCommand(placeholder, 'logsHandler', 'private-id', background.capability)).toBe(false)
    expect(process.exitCode).toBe(1)
    expect(stderr.mock.calls).toEqual([['Error: Background session support is unavailable in this build.\n']])
  } finally {
    process.exitCode = previous ?? 0
  }
})

test('optional dispatch waits for completion and forwards rejections without retrying', async () => {
  const pending = Promise.withResolvers<void>()
  const handler = mock((_args: string[]) => pending.promise)
  const args = ['list', 'job']
  const completed = mock((handled: boolean) => handled)
  const result = runOptionalCommand({ handler }, 'handler', args, 'Templates').then(completed)
  await Promise.resolve()
  expect(completed).not.toHaveBeenCalled()
  expect(handler.mock.calls[0]?.[0]).toBe(args)
  pending.resolve()
  expect(await result).toBe(true)
  const failed = new Error('command failed')
  handler.mockRejectedValueOnce(failed)
  await expect(runOptionalCommand({ handler }, 'handler', args, 'Templates')).rejects.toBe(failed)
  expect(handler).toHaveBeenCalledTimes(2)
})

test('the default CLI bundle eliminates optional modules and each flag keeps only its imports', async () => {
  const modules = new Map(commands.map(({ module, flag }) => [module, flag]))
  for (const flag of new Set(['', ...modules.values()])) {
    const build = await Bun.build({
      entrypoints: [entrypoint],
      target: 'bun',
      external: ['*'],
      features: flag ? ['TRANSCRIPT_CLASSIFIER', flag] : ['TRANSCRIPT_CLASSIFIER'],
      minify: { syntax: true },
    })
    const code = await build.outputs[0].text()
    for (const [module, requiredFlag] of modules) {
      const path = '../' + module.replace(/\.ts$/, '.js')
      expect(code.includes(path), path).toBe(flag === requiredFlag)
    }
  }
})

// Bun folds feature() at load time. Each invocation has its own storage root
// and a tripwire before the ordinary CLI could handle the prompt.
function runCli(
  command: typeof commands[number],
  implementation: 'shipped' | 'available' | 'marked' | 'missing' | 'invalid',
) {
  const home = mkdtempSync(join(tmpdir(), 'cli-optional-'))
  try {
    const preload = join(home, 'observe.ts')
    writeFileSync(preload, `
      import { mock } from 'bun:test'
      import { writeSync } from 'node:fs'
      mock.module(${JSON.stringify(join(src, 'main.tsx'))}, () => ({
        main() { throw new Error('Unexpected ordinary CLI invocation') },
      }))
      const implementation = ${JSON.stringify(implementation)}
      if (implementation !== 'shipped') {
        mock.module(${JSON.stringify(join(src, command.module))}, () => {
          const handler = ${JSON.stringify(command.handler)}
          if (implementation === 'missing') return { psHandler() { throw new Error('Wrong handler') } }
          if (implementation === 'invalid') return { [handler]: true }
          return {
            ...(implementation === 'marked' ? { __stubMissing: true } : {}),
            async [handler](...args) {
              await Promise.resolve()
              writeSync(1, JSON.stringify(args))
              process.exitCode = 7
            },
          }
        })
      }
    `)
    const result = Bun.spawnSync([
      process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
      '--feature=' + command.flag, '--preload', join(src, '../preload.ts'), '--preload', preload,
      entrypoint, ...command.args,
    ], {
      cwd: home,
      env: createSandboxedTestEnvironment(home, {
        PATH: process.env.PATH!,
        ECHOFLOW_SKIP_DOTENV: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
        DISABLE_TELEMETRY: '1',
      }),
      stdin: 'ignore',
      timeout: 15_000,
    })
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
  } finally {
    removeTestSandbox(home, 'cli-optional')
  }
}

function expectUnavailable(command: typeof commands[number], result: ReturnType<typeof runCli>) {
  expect(result.code, result.stderr).toBe(1)
  expect(result.stdout).toBe('')
  expect(result.stderr.trim()).toBe(`Error: ${command.capability} is unavailable in this build.`)
}

test.each(commands)('unavailable $flag command $args stops before normal CLI dispatch', command => {
  expectUnavailable(command, runCli(command, 'shipped'))
})

test.each(['marked', 'missing', 'invalid'] as const)('rejects partial background exports (%s)', kind => {
  const command = commands.find(command => command.handler === 'logsHandler')!
  expectUnavailable(command, runCli(command, kind))
})

test.each(commands)('$flag command $args forwards the original argument and preserves exit behavior', command => {
  const { code, stdout, stderr } = runCli(command, 'available')
  // Templates explicitly exit after Ink completes, even if it left open handles.
  expect(code, stderr).toBe(command.flag === 'TEMPLATES' ? 0 : 7)
  expect(stderr).toBe('')
  expect(stdout).toBe(JSON.stringify([command.forwarded]))
})
