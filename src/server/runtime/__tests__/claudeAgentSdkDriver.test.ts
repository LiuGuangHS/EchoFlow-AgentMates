import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  RuntimeBusyError,
  RuntimeStartupError,
  UnsupportedRuntimeCapabilityError,
  type RuntimeEvent,
  type RuntimeInstallation,
} from '../contract.js'
import { createClaudeAgentSdkDriver, type ClaudeAgentSdkDriverOptions } from '../claudeAgentSdkDriver.js'
import { createFakeSdk, sdkDelta, type FakeSdk } from '../__fixtures__/fakeSdkQuery.js'
import { drainRuntimeEvents, readScriptedApproval, runRuntimeContractSuite, runScriptedTurn } from '../__fixtures__/contractSuite.js'

runRuntimeContractSuite('claude-agent-sdk over a fake query()', () => createClaudeAgentSdkDriver({ query: createFakeSdk().query }))

const installation: RuntimeInstallation = {
  installationId: 'claude-agent-sdk:test',
  engineId: 'claude-code',
  driverId: 'claude-agent-sdk',
  distribution: 'custom',
  location: { kind: 'local' },
  executablePath: process.execPath,
  version: null,
}
const sandboxes: string[] = []
afterEach(() => {
  for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Temp config dir and a fake key: nothing here can reach the real HOME, ~/.claude, a model, or the network. */
async function open(overrides: Partial<ClaudeAgentSdkDriverOptions> = {}) {
  const sdk = createFakeSdk()
  const driver = createClaudeAgentSdkDriver({ query: sdk.query, interruptTimeoutMs: 50, ...overrides })
  const config = mkdtempSync(join(tmpdir(), 'echoflow-sdk-'))
  sandboxes.push(config)
  const env = { CLAUDE_CONFIG_DIR: config, ANTHROPIC_API_KEY: 'sk-test-fake' }
  const connection = await driver.start({ installation, runId: 'run-1', cwd: config, env })
  const session = await connection.openSession({ sessionId: 'session-1', cwd: config })
  return { sdk, connection, session, config }
}

function queryCall(sdk: FakeSdk) {
  const [call] = sdk.calls
  if (!call) throw new Error('Expected the session to start an SDK query')
  return call
}

const kinds = (events: RuntimeEvent[]) => events.map((event) => event.kind)

describe('claudeAgentSdkDriver', () => {
  test('start without an injected query() fails with a typed startup error', async () => {
    await expect(createClaudeAgentSdkDriver().start({ installation, runId: 'run-1', cwd: '/tmp' })).rejects.toBeInstanceOf(RuntimeStartupError)
  })

  test('a synchronous query startup failure closes the input and aborts only that attempt', async () => {
    const sdk = createFakeSdk()
    let signal: AbortSignal | undefined
    let firstRead: Promise<IteratorResult<unknown>> | undefined
    const driver = createClaudeAgentSdkDriver({
      query(args) {
        if (signal) return sdk.query(args)
        signal = args.options.abortController.signal
        firstRead = args.prompt[Symbol.asyncIterator]().next()
        throw new Error('fixture launch failure')
      },
    })
    const cwd = mkdtempSync(join(tmpdir(), 'echoflow-sdk-'))
    sandboxes.push(cwd)
    const connection = await driver.start({ installation, runId: 'run-1', cwd, env: { CLAUDE_CONFIG_DIR: cwd } })
    const request = { sessionId: 'session-1', cwd }
    try {
      await expect(connection.openSession(request)).rejects.toBeInstanceOf(RuntimeStartupError)
      expect(signal?.aborted).toBe(true)
      if (!firstRead) throw new Error('Expected the failed query to read its input')
      expect((await firstRead).done).toBe(true)
      const session = await connection.openSession(request)
      expect(kinds(await runScriptedTurn(session, 'hello'))).toContain('assistant.delta')
      expect(sdk.calls).toHaveLength(1)
    } finally {
      await connection.close()
    }
    expect(queryCall(sdk).aborted).toBe(true)
  })

  test('opens the SDK in streaming-input mode with the given env and manual approvals', async () => {
    const { sdk, session, config, connection } = await open()
    expect(sdk.calls).toHaveLength(1)
    const { options } = queryCall(sdk)
    expect(options.permissionMode).toBe('default')
    expect(options.includePartialMessages).toBe(true)
    expect(options.cwd).toBe(config)
    expect(options.pathToClaudeCodeExecutable).toBe(process.execPath)
    expect(options.env.CLAUDE_CONFIG_DIR).toBe(config)
    expect(options.env.ANTHROPIC_API_KEY).toBe('sk-test-fake')
    expect(options.sessionId).toBe(session.nativeSessionId)
    expect(options.sessionId).toMatch(/^[0-9a-f-]{36}$/)
    expect(typeof options.canUseTool).toBe('function')
    expect(options.abortController).toBeInstanceOf(AbortController)
    await connection.close()
  })

  test('inputs the SDK path cannot honor are rejected, not dropped', async () => {
    const { sdk, connection, config } = await open()
    const inputs = [
      { textOnly: true },
      { systemPromptAppend: 'Only summarize' },
      { additionalDirectories: ['/workspace'] },
      { permissionMode: 'plan' },
      { model: { provider: 'p', model: 'm' } },
      { reasoningEffort: 'high' },
      { mcpServers: [{ kind: 'stdio' as const, name: 'x', command: 'x' }] },
    ]
    for (const input of inputs) {
      await expect(connection.openSession({ sessionId: 'session-2', cwd: config, ...input })).rejects.toBeInstanceOf(UnsupportedRuntimeCapabilityError)
    }
    expect(sdk.calls).toHaveLength(1)
    await connection.close()
  })

  test('queue edits reject with the declared unsupported capability without sending SDK input', async () => {
    const { sdk, session, connection } = await open()
    try {
      await expect(session.updateQueue('item-1', { kind: 'remove' })).rejects.toMatchObject({ name: 'UnsupportedRuntimeCapabilityError', message: 'the runtime does not support prompt.queue' })
      expect(queryCall(sdk).prompts).toHaveLength(0)
    } finally {
      await connection.close()
    }
  })

  test('capabilities claim only what a test drives, and every unsupported leaf says why', async () => {
    const { connection } = await open()
    const c = connection.capabilities
    for (const leaf of [c.prompt.text, c.approval.tool, c.session.close, c.observability.usage]) expect(leaf.state).toBe('native')
    const unsupported = [
      c.session.list, c.session.resume, c.session.fork, c.session.delete,
      c.prompt.image, c.prompt.steer, c.prompt.queue,
      c.config.model, c.config.reasoningEffort, c.config.permissionMode,
      c.extensions.mcpStdio, c.extensions.mcpHttp,
      c.subagent.delegate, c.jobs.list, c.checkpoints.files, c.commands.catalog,
    ]
    for (const leaf of unsupported) {
      expect(leaf.state).toBe('unsupported')
      expect((leaf.note ?? '').length).toBeGreaterThan(0)
    }
    await connection.close()
  })

  test('a subagent delta cannot become part of the main SDK answer', async () => {
    const { sdk, session, connection } = await open()
    try {
      const iterator = session.send({ text: 'hello' })[Symbol.asyncIterator]()
      sdk.emit({ ...sdkDelta('child only'), parent_tool_use_id: 'child-tool' })
      const events = await drainRuntimeEvents(iterator)
      expect(events.filter(event => event.kind === 'assistant.delta').map(event => event.text)).toEqual(['one', 'two'])
      expect(events.filter(event => event.kind === 'turn.completed').map(event => event.reason)).toEqual(['end_turn'])
    } finally {
      await connection.close()
    }
  })

  test('a denied approval reaches the SDK as a deny with a message', async () => {
    const { sdk, session, connection } = await open()
    try {
      const iterator = session.send({ text: 'ask' })[Symbol.asyncIterator]()
      const { requestId, options } = await readScriptedApproval(iterator)
      expect(options.map((option) => option.effect)).toEqual(['allow-once', 'deny'])
      await session.respondApproval(requestId, 'deny')
      const rest = await drainRuntimeEvents(iterator)
      const [decision] = sdk.permissionResults
      expect(decision).toMatchObject({ behavior: 'deny' })
      if (!decision || typeof decision !== 'object' || !('message' in decision)) {
        throw new Error('Expected an SDK denial message')
      }
      expect(typeof decision.message).toBe('string')
      expect(rest[0]).toMatchObject({ kind: 'approval.resolved', requestId, decision: { optionId: 'deny', decidedBy: 'user' } })
      expect(kinds(rest)).toContain('turn.completed')
    } finally {
      await connection.close()
    }
  })

  test('interrupt reaches the SDK, ends the turn as cancelled, and the next send works', async () => {
    const { sdk, session, connection } = await open()
    const iterator = session.send({ text: 'slow' })[Symbol.asyncIterator]()
    await iterator.next()
    const result = await session.interrupt()
    expect(queryCall(sdk).interrupts).toBe(1)
    expect(result).toMatchObject({ status: 'cancelled', forcedTerminate: false })
    const rest = await drainRuntimeEvents(iterator)
    expect(rest.filter(event => event.kind === 'turn.completed').map(event => event.reason)).toEqual(['cancelled'])
    expect(kinds(await runScriptedTurn(session, 'hello'))).toContain('turn.completed')
    await connection.close()
  })

  test('an engine that ignores interrupt is reported as cancelling, not cancelled', async () => {
    const { sdk, session, connection } = await open()
    const iterator = session.send({ text: 'stuck' })[Symbol.asyncIterator]()
    await iterator.next()
    const result = await session.interrupt()
    expect(queryCall(sdk).interrupts).toBe(1)
    expect(result).toMatchObject({ status: 'cancelling', forcedTerminate: false })
    expect(() => session.send({ text: 'hello' })).toThrow(RuntimeBusyError)
    await connection.close()
  })

  test('closing a session mid-turn ends the turn as cancelled and tears the engine down', async () => {
    const { sdk, session, connection } = await open()
    const iterator = session.send({ text: 'slow' })[Symbol.asyncIterator]()
    await iterator.next()
    await session.close()
    expect(queryCall(sdk).aborted).toBe(true)
    const rest = await drainRuntimeEvents(iterator)
    expect(rest.filter(event => event.kind === 'turn.completed').map(event => event.reason)).toEqual(['cancelled'])
    await connection.close()
  })
})

describe('claudeAgentSdkDriver transport faults', () => {
  test('a request the engine refuses ends the turn as an error and the session stays usable', async () => {
    const { sdk, session, connection } = await open()
    const events = await runScriptedTurn(session, 'refuse')
    expect(sdk.faults).toEqual(['refuse'])
    expect(events.find((event) => event.kind === 'diagnostic')).toMatchObject({ level: 'error', code: 'sdk.turn_failed', message: expect.stringContaining('401') })
    expect(events.find((event) => event.kind === 'turn.completed')).toMatchObject({ reason: 'error' })
    expect(events.at(-1)).toMatchObject({ kind: 'session.state', state: 'idle' })
    expect(kinds(await runScriptedTurn(session, 'hello'))).toContain('assistant.delta')
    await connection.close()
  })

  test('a stream that throws mid-turn closes the turn as an error and reports the engine gone', async () => {
    const { sdk, session, connection } = await open()
    const events = await runScriptedTurn(session, 'crash')
    expect(sdk.faults).toEqual(['crash'])
    expect(kinds(events)).toEqual(['session.state', 'assistant.delta', 'diagnostic', 'engine.exited', 'turn.completed', 'session.state'])
    expect(events[2]).toMatchObject({ level: 'error', code: 'sdk.engine_failed', message: expect.stringContaining('EPIPE') })
    expect(events[3]).toMatchObject({ code: null, signal: null })
    expect(events[4]).toMatchObject({ reason: 'error' })
    expect(events.at(-1)).toMatchObject({ state: 'closed' })
    // A later send neither throws nor hangs: it fails closed.
    const later = await runScriptedTurn(session, 'hello')
    expect(kinds(later)).toEqual(['session.state', 'diagnostic', 'turn.completed', 'session.state'])
    expect(later[1]).toMatchObject({ code: 'sdk.engine_gone' })
    expect(later[2]).toMatchObject({ reason: 'error' })
    await connection.close()
  })

  test('a stream that ends without a result is an engine exit, not a hung turn', async () => {
    const { sdk, session, connection } = await open()
    const events = await runScriptedTurn(session, 'vanish')
    expect(sdk.faults).toEqual(['vanish'])
    expect(kinds(events)).toEqual(['session.state', 'assistant.delta', 'diagnostic', 'engine.exited', 'turn.completed', 'session.state'])
    expect(events[2]).toMatchObject({ code: 'sdk.engine_failed' })
    expect(events[4]).toMatchObject({ reason: 'error' })
    await connection.close()
  })

  test('output that arrives after close is dropped without an event or an unhandled error', async () => {
    const { sdk, session, connection } = await open()
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const engineTurns: RuntimeEvent[][] = []
      session.onEngineTurn(async (events) => {
        const seen: RuntimeEvent[] = []
        for await (const event of events) seen.push(event)
        engineTurns.push(seen)
      })
      await runScriptedTurn(session, 'hello')
      await session.close()
      sdk.emit(sdkDelta('too late'))
      expect(queryCall(sdk).aborted).toBe(true)
      expect(sdk.lateOutput).toBe(1)
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(engineTurns).toEqual([])
      expect(unhandled).toEqual([])
      await connection.close()
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
