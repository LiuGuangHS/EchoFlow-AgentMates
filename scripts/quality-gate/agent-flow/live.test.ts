import { afterAll, describe, expect, onTestFinished, spyOn, test } from 'bun:test'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { offlineFetch } from '../../../src/server/__tests__/helpers/offlineFetch'

import {
  applyLiveTargetSandboxOverrides,
  collectLiveEffortFields,
  describeLiveTarget,
  executeAgentFlowAgainstProvider,
  LIVE_SCENARIO_RUNNERS,
  resolveLiveTarget,
} from './live'
import { executeAgentFlow, pipeToFile, SessionSocket, waitForHttp } from './execute'
import { lanesForMode } from '../modes'
import { LIVE_AGENT_FLOW_SCENARIOS, LIVE_FLOW_COVERAGE, LIVE_FLOW_EXCLUSIONS } from './liveScenarios'

/**
 * Everything here runs without a provider. The parts of the live lane that can be
 * tested for free are the parts that decide whether to spend money at all — target
 * resolution and the confirmation gate — so those are exactly what is pinned.
 */

const root = mkdtempSync(join(tmpdir(), 'agentmates-live-test-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

function configDirWith(providers: Array<{ id: string; name: string; models?: Record<string, string> }>) {
  const dir = mkdtempSync(join(root, 'config-'))
  mkdirSync(join(dir, 'echoflow-code'), { recursive: true })
  writeFileSync(
    join(dir, 'echoflow-code', 'providers.json'),
    JSON.stringify({ activeId: providers[0]?.id ?? null, providers }),
  )
  return dir
}

describe('agent server lifecycle', () => {
  const runtime: {
    spawn(command: string[], options: { env: Record<string, string>; stdout: 'pipe'; stderr: 'pipe' }): Bun.ReadableSubprocess
  } = Bun

  function fixture(code: number) {
    const rootDir = mkdtempSync(join(root, 'runner-'))
    mkdirSync(join(rootDir, 'scripts/quality-gate/agent-flow/fixtures/workspace'), { recursive: true })
    const artifactDir = join(rootDir, 'artifacts')
    const label = 'fixture-' + crypto.randomUUID()
    const parentConfig = process.env.CLAUDE_CONFIG_DIR
    const parentHome = process.env.HOME
    process.env.CLAUDE_CONFIG_DIR = join(rootDir, 'parent')
    const launch = Bun.spawn
    let child: Bun.PipedSubprocess | undefined
    let home: string | undefined
    const spawn = spyOn(runtime, 'spawn').mockImplementation((_command, { env }) => {
      home = env.HOME
      child = launch([
        process.execPath, '--no-env-file', '--no-install', '-e',
        `await Bun.stdin.text(); console.log('fixture exit ${code}'); process.exit(${code})`,
      ], { env: { ...env, PATH: process.env.PATH }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
      return child
    })
    function processFixture() {
      if (!child) throw new Error('Missing fixture process')
      return child
    }
    async function finish() {
      const server = processFixture()
      await server.stdin.end()
      await server.exited
    }
    const probe = spyOn(globalThis, 'fetch').mockImplementation(offlineFetch(async () => {
      await finish()
      return new Response('late ready')
    }))
    onTestFinished(async () => {
      probe.mockRestore()
      spawn.mockRestore()
      if (parentConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = parentConfig
      if (child) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        await child.exited
      }
    })
    const options = {
      rootDir, artifactDir, label, seedProviders: false, scenarios: [], runners: {}, stepTimeoutMs: 500,
      async resolveTarget() { throw new Error('late health response selected a provider') },
    }
    function checkCleanup() {
      expect(spawn).toHaveBeenCalledTimes(1)
      expect(process.env.HOME).toBe(parentHome)
      expect(process.env.CLAUDE_CONFIG_DIR).toBe(join(rootDir, 'parent'))
      expect(readdirSync(tmpdir()).filter(name => name.includes(label))).toEqual([])
      if (!home) throw new Error('Missing fixture HOME')
      expect(existsSync(home)).toBe(false)
      const server = processFixture()
      expect(server.exitCode !== null || server.signalCode !== null).toBe(true)
      expect(server.stdout.locked).toBe(false)
      expect(server.stderr.locked).toBe(false)
      if (!server.signalCode) {
        expect(server.exitCode).toBe(code)
        expect(readFileSync(join(artifactDir, 'server.log'), 'utf8')).toContain(`fixture exit ${code}`)
      }
    }
    return { options, probe, spawn, finish, checkCleanup }
  }

  test.each([0, 23])('rejects a late health success after the child exits with %i', async code => {
    const { options, checkCleanup } = fixture(code)
    await expect(executeAgentFlowAgainstProvider(options)).rejects.toThrow(`exited before readiness (code ${code})`)
    checkCleanup()
  })

  test('a healthy response past the deadline cannot start a scenario', async () => {
    let now = 1000
    const child = Promise.withResolvers<number>()
    using clock = spyOn(Date, 'now').mockImplementation(() => now)
    using probe = spyOn(globalThis, 'fetch').mockImplementation(offlineFetch(async () => {
      now += 60_001
      return new Response('late ready')
    }))
    await expect(waitForHttp('http://fixture.invalid/health', 60_000, { exited: child.promise }))
      .rejects.toThrow('Timed out waiting')
    child.resolve(0)
    expect(probe).toHaveBeenCalledTimes(1)
  })

  test('the mock CLI lane rejects a late ready response and keeps its evidence', async () => {
    const { options, checkCleanup } = fixture(19)
    await expect(executeAgentFlow(options)).rejects.toThrow('exited before readiness (code 19)')
    expect(existsSync(join(options.artifactDir, 'agent-flow-results.json'))).toBe(true)
    checkCleanup()
  })

  test('child exit aborts an in-flight probe without a retry', async () => {
    const { options, probe, finish, checkCleanup } = fixture(27)
    const pending = Promise.withResolvers<Response>()
    let aborted = false
    probe.mockImplementation(offlineFetch(async (_input, init) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true
        pending.resolve(new Response('late success'))
      }, { once: true })
      await finish()
      return pending.promise
    }))
    await expect(executeAgentFlowAgainstProvider(options)).rejects.toThrow('exited before readiness (code 27)')
    expect(aborted).toBe(true)
    expect(probe).toHaveBeenCalledTimes(1)
    checkCleanup()
  })

  test('target failure survives a second failure at shutdown', async () => {
    const { options, probe, finish, checkCleanup } = fixture(29)
    const first = new Error('fixture target failed')
    probe.mockResolvedValueOnce(new Response('ready'))
    await expect(executeAgentFlowAgainstProvider({
      ...options,
      async resolveTarget() {
        await finish()
        throw first
      },
    })).rejects.toBe(first)
    checkCleanup()
  })

  test('a scenario failure stays visible when the server also exits unexpectedly', async () => {
    const { options, probe, finish, checkCleanup } = fixture(31)
    probe.mockResolvedValueOnce(new Response('ready'))
    await expect(executeAgentFlowAgainstProvider({
      ...options,
      async resolveTarget() {
        return { providerId: 'fixture', providerName: 'Fixture', modelId: 'offline', host: 'fixture.invalid', source: 'fixture' }
      },
      scenarios: [{ id: 'fixture', title: 'Fixture failure' }],
      runners: {
        async fixture() {
          await finish()
          throw new Error('fixture scenario failed')
        },
      },
    })).rejects.toThrow(/fixture scenario failed[\s\S]*exited before shutdown \(code 31\)/)
    checkCleanup()
  })

  test('a ready server is reaped and both log pipes are released before returning', async () => {
    const { options, probe, checkCleanup } = fixture(0)
    probe.mockResolvedValueOnce(new Response('ready'))
    await expect(executeAgentFlowAgainstProvider({
      ...options,
      async resolveTarget() {
        return { providerId: 'fixture', providerName: 'Fixture', modelId: 'offline', host: 'fixture.invalid', source: 'fixture' }
      },
    })).resolves.toEqual([])
    checkCleanup()
  })

  test('a log write failure cancels the pipe and releases its reader even when cancellation fails', async () => {
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('diagnostic')) },
      cancel() {
        cancelled = true
        throw new Error('fixture cancel failed')
      },
    })
    await expect(pipeToFile(stream, join(root, 'absent', 'server.log'))).rejects.toThrow('ENOENT')
    expect(cancelled).toBe(true)
    expect(stream.locked).toBe(false)
  })

  test('a spawn failure releases both temporary roots and keeps the first error', async () => {
    const { options, probe, spawn } = fixture(0)
    const failure = new Error('fixture spawn failed')
    spawn.mockImplementationOnce(() => { throw failure })
    await expect(executeAgentFlowAgainstProvider(options)).rejects.toBe(failure)
    expect(probe).not.toHaveBeenCalled()
    expect(readdirSync(tmpdir()).filter(name => name.includes(options.label))).toEqual([])
  })
})

describe('session socket lifecycle', () => {
  function openFixture() {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket')!
    const wire = {
      onopen: null as (() => void) | null,
      onmessage: null as ((event: { data: string }) => void) | null,
      onclose: null as (() => void) | null,
      onerror: null as (() => void) | null,
      closes: 0,
      close() { this.closes++ },
      send(_text: string) {},
    }
    Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: function () { return wire } })
    const socket = new SessionSocket('http://fixture.invalid', 'fixture')
    onTestFinished(() => {
      Object.defineProperty(globalThis, 'WebSocket', original)
      socket.close()
    })
    const opening = socket.open()
    const deliver = wire.onmessage!
    const receive = (type: string) => deliver({ data: JSON.stringify({ type }) })
    const assertReleased = () => {
      expect([wire.onopen, wire.onmessage, wire.onerror, wire.onclose]).toEqual([null, null, null, null])
      receive('message_complete')
      expect(socket.messages.some(message => message.type === 'message_complete')).toBe(false)
    }
    return { wire, socket, opening, receive, assertReleased }
  }

  test('a failed handshake releases the socket and ignores queued frames', async () => {
    const { wire, opening, assertReleased } = openFixture()
    wire.onerror!()
    await expect(opening).rejects.toThrow('WebSocket failed to open')
    expect(wire.closes).toBe(1)
    assertReleased()
  })

  test('a disconnect after stop defeats a late completion and removes every handler', async () => {
    const { wire, socket, opening, receive, assertReleased } = openFixture()
    wire.onopen!()
    receive('connected')
    await opening
    wire.send = text => {
      if (JSON.parse(text).type === 'user_message') receive('content_delta')
      else {
        wire.onclose?.()
        receive('message_complete')
      }
    }
    await expect(LIVE_SCENARIO_RUNNERS['live-interrupt']!({
      baseUrl: 'http://fixture.invalid', workRoot: root, configDir: root, artifactDir: root, stepTimeoutMs: 100,
      target: { providerId: 'fixture', providerName: 'Fixture', modelId: 'offline', host: 'fixture.invalid', source: 'fixture' },
      async createSession() { return 'fixture' },
      async openSocket() { return socket },
      pinRuntime() {},
    })).rejects.toThrow('WebSocket closed')
    assertReleased()
  })

  test('closing an active wait ignores late success and closes only once', async () => {
    const { wire, socket, opening, receive, assertReleased } = openFixture()
    wire.onopen!()
    receive('connected')
    await opening
    const pending = socket.waitFor(message => message.type === 'message_complete', 250, 'completion')
    socket.close()
    socket.close()
    receive('message_complete')
    await expect(pending).rejects.toThrow('WebSocket closed')
    expect(wire.closes).toBe(1)
    assertReleased()
  })

  test('disconnecting during the quiet period cannot prove that streaming stopped', async () => {
    const { wire, socket, opening, receive, assertReleased } = openFixture()
    wire.onopen!()
    receive('connected')
    await opening
    const observing = socket.waitWhileConnected(3_000)
    wire.onclose!()
    await expect(observing).rejects.toThrow('WebSocket closed')
    assertReleased()
  })
})

describe('live target resolution', () => {
  const configDir = configDirWith([
    { id: 'aaaaaaaa-0000-4000-8000-000000000001', name: 'LM Studio', models: { main: 'local-model' } },
    { id: 'aaaaaaaa-0000-4000-8000-000000000002', name: 'DeepSeek', models: { main: 'deepseek-chat' } },
    { id: 'aaaaaaaa-0000-4000-8000-000000000003', name: 'DeepSeek Backup', models: { main: 'deepseek-chat' } },
  ])

  // The whole point of the gate: never pick a provider on the user's behalf. An
  // implicit fallback to the active provider is how a test run bills someone for a
  // model they did not choose.
  test('refuses to run without an explicit provider', () => {
    expect(() => resolveLiveTarget(undefined, { configDir })).toThrow(/--provider is required/)
  })

  test('refuses an ambiguous selector instead of picking one', () => {
    // 'deep' substring-matches both DeepSeek entries and names neither.
    expect(() => resolveLiveTarget('deep', { configDir })).toThrow(/matches 2 providers/)
  })

  // An exact name is not ambiguous just because it prefixes another entry, or
  // 'DeepSeek' would be unusable for as long as 'DeepSeek Backup' exists.
  test('an exact name beats a longer substring match', () => {
    expect(resolveLiveTarget('DeepSeek', { configDir }).providerName).toBe('DeepSeek')
  })

  test('resolves an exact name and takes the provider main model', () => {
    const target = resolveLiveTarget('LM Studio', { configDir })
    expect(target.providerId).toBe('aaaaaaaa-0000-4000-8000-000000000001')
    expect(target.modelId).toBe('local-model')
  })

  test('resolves by id, and an explicit model wins over the configured one', () => {
    const target = resolveLiveTarget('aaaaaaaa-0000-4000-8000-000000000002', {
      configDir,
      modelId: 'override',
      effortLevel: 'xhigh',
      disableExperimentalBetas: true,
    })
    expect(target.providerName).toBe('DeepSeek')
    expect(target.modelId).toBe('override')
    expect(target.effortLevel).toBe('xhigh')
    expect(target.disableExperimentalBetas).toBe(true)
  })

  test('changes beta handling only in the sandboxed provider copy', () => {
    const sandboxConfigDir = configDirWith([
      { id: 'provider-id', name: 'Gateway', models: { main: 'gpt-5.6-sol' } },
    ])
    const target = resolveLiveTarget('Gateway', {
      configDir: sandboxConfigDir,
      disableExperimentalBetas: true,
    })

    applyLiveTargetSandboxOverrides(sandboxConfigDir, target)

    const stored = JSON.parse(readFileSync(join(sandboxConfigDir, 'echoflow-code', 'providers.json'), 'utf8')) as {
      providers: Array<{ disableExperimentalBetas?: boolean }>
    }
    expect(stored.providers[0]?.disableExperimentalBetas).toBe(true)
  })

  test('finds effort in Anthropic, Chat Completions and Responses request shapes', () => {
    expect(collectLiveEffortFields({
      anthropic: { output_config: { effort: 'xhigh' } },
      chat: { reasoning_effort: 'high' },
      responses: { reasoning: { effort: 'medium' } },
    })).toEqual([
      { path: 'request.body.anthropic.output_config.effort', value: 'xhigh' },
      { path: 'request.body.chat.reasoning_effort', value: 'high' },
      { path: 'request.body.responses.reasoning.effort', value: 'medium' },
    ])
  })

  test('finds effort inside the JSON snapshot stored by trace capture', () => {
    expect(collectLiveEffortFields({
      contentType: 'json',
      preview: JSON.stringify({ output_config: { effort: 'xhigh' } }),
    })).toEqual([
      { path: 'request.body.output_config.effort', value: 'xhigh' },
    ])
  })

  test('names the configured providers when nothing matches', () => {
    expect(() => resolveLiveTarget('nope', { configDir })).toThrow(/LM Studio/)
  })

  test('says where to configure one when there are none', () => {
    expect(() => resolveLiveTarget('anything', { configDir: configDirWith([]) })).toThrow(/No providers configured/)
  })
})

describe('confirmation banner', () => {
  const target = {
    providerId: 'id-1',
    providerName: 'LM Studio',
    modelId: 'local-model',
    host: 'x',
    source: '/tmp/providers.json',
  }

  test('states the cost, the target and how to proceed', () => {
    const banner = describeLiveTarget({
      ...target,
      effortLevel: 'xhigh',
      disableExperimentalBetas: true,
    }, 6)
    expect(banner).toContain('real money')
    expect(banner).toContain('LM Studio')
    expect(banner).toContain('local-model')
    expect(banner).toContain('xhigh')
    expect(banner).toContain('sandbox copy only')
    expect(banner).toContain('--yes')
  })

  // A banner that leaks a key into a terminal or a CI log is worse than no banner.
  test('carries no credential material', () => {
    expect(describeLiveTarget(target, 6)).not.toMatch(/sk-|api[_-]?key|token|Bearer/i)
  })
})

describe('live scenario catalog', () => {
  test.each(['already complete', 'already idle', 'running', 'late delta'])('rejects false interrupt evidence: %s', async scenario => {
    const socket = new SessionSocket('http://fixture.invalid', 'fixture')
    socket.send = message => {
      if (message.type === 'user_message') {
        socket.messages.push({ type: 'content_delta' })
        if (scenario === 'already complete') socket.messages.push({ type: 'message_complete' })
        if (scenario === 'already idle') {
          socket.messages.push({ type: 'system_notification', subtype: 'session_state_changed', data: { state: 'idle' } })
        }
      } else if (scenario === 'already idle') {
        socket.messages.push({ type: 'message_complete' })
      } else if (scenario === 'running') {
        socket.messages.push({ type: 'session_state_changed', state: 'running' })
      } else if (scenario === 'late delta') {
        socket.messages.push({ type: 'message_complete' }, { type: 'content_delta' })
      }
    }
    const run = LIVE_SCENARIO_RUNNERS['live-interrupt']({
      baseUrl: 'http://fixture.invalid', workRoot: root, configDir: root, artifactDir: root, stepTimeoutMs: 50,
      target: { providerId: 'fixture', providerName: 'Fixture', modelId: 'offline', host: 'fixture.invalid', source: 'fixture' },
      async createSession() { return 'fixture' },
      async openSocket() { return socket },
      pinRuntime() {},
    })
    await expect(run).rejects.toThrow(scenario === 'late delta' ? 'content_delta' : 'stop')
  })

  test('every scenario has a runner and a reason it works on any model', () => {
    for (const scenario of LIVE_AGENT_FLOW_SCENARIOS) {
      expect(typeof LIVE_SCENARIO_RUNNERS[scenario.id], scenario.id).toBe('function')
      expect(scenario.modelAgnosticBecause.length, `${scenario.id} needs a real justification`).toBeGreaterThan(40)
    }
  })

  test('covers every flow it claims, and documents each gap', () => {
    const covered = new Set(LIVE_AGENT_FLOW_SCENARIOS.flatMap((scenario) => scenario.covers))
    expect([...LIVE_FLOW_COVERAGE].filter((item) => !covered.has(item))).toEqual([])
    // A flow dropped from the live lane must say why, so nobody assumes it is covered.
    for (const reason of Object.values(LIVE_FLOW_EXCLUSIONS)) {
      expect(reason.length).toBeGreaterThan(40)
    }
  })

  test('asserts on protocol and disk, never on generated text', () => {
    // Guards the rule that keeps this provider-agnostic: the moment an assertion
    // compares model output, the lane only passes for whoever wrote it.
    const runnerBody = Object.values(LIVE_SCENARIO_RUNNERS).map(String).join('\n')
    expect(runnerBody).not.toMatch(/\.text\s*===\s*['"]/)
    expect(runnerBody).not.toMatch(/toContain\(['"](?!ALLOWED)/)
  })
})

describe('lane placement', () => {
  // The reason this file exists rather than a mode entry: a live lane in any CI mode
  // would mean CI needs credentials, which contradicts the brief that every
  // contributor can pass the required gate with no provider at all.
  test('is registered in no quality-gate mode', () => {
    for (const mode of ['pr', 'baseline', 'release'] as const) {
      for (const { id, command } of lanesForMode(mode)) {
        expect(id).not.toContain('agent-flow-live')
        expect(command ?? []).not.toContain('check:agent-flow:live')
      }
    }
  })

  test('is not referenced by any workflow', () => {
    for (const file of ['pr-quality.yml', 'nightly-quality.yml']) {
      const workflow = readFileSync(join(import.meta.dir, '../../../.github/workflows', file), 'utf8')
      expect(workflow, `${file} must not run the live lane`).not.toContain('agent-flow:live')
    }
  })
})
