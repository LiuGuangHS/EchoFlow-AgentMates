import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolveTestNodeExecutable } from '../../../../scripts/pr/test-environment.js'
import { runRuntimeCapabilitySuite, runScriptedTurn, startContractDriver } from '../__fixtures__/contractSuite.js'
import {
  NativeHistoryMismatchError, RuntimeBusyError, UnsupportedRuntimeCapabilityError,
  type RuntimeDriver, type RuntimeEvent, type RuntimeExit, type RuntimeInstallation,
  type RuntimeSession, type RuntimeStartInput,
} from '../contract.js'
import { createDshNativeDriver } from '../dshNativeDriver.js'
import { createRuntimeHost } from '../controlPlane.js'

const harness = join(import.meta.dir, '../../../../harness')
const workerPath = join(harness, 'src/nativeWorker.js')
const node = process.env.ECHOFLOW_TEST_NODE ?? resolveTestNodeExecutable()
const installation: RuntimeInstallation = {
  engineId: 'echoflow-agent', driverId: 'dsh-native', executablePath: node, installationId: 'native:test',
  distribution: 'system', location: { kind: 'local' }, version: null,
}
const model = { provider: 'my-provider', model: 'demo/model' }
const fingerprint = 'a'.repeat(64)
const cleanup: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (let release = cleanup.pop(); release; release = cleanup.pop()) await release()
})

function directories() {
  const root = mkdtempSync(join(tmpdir(), 'native driver-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'workspace')
  mkdirSync(cwd)
  return { root, cwd, home: join(root, 'native') }
}

async function fixture(sequence = ['success'], instrument = '') {
  const { root, cwd, home } = directories()
  const { startMockLlmServer } = await import(Bun.resolveSync('@deepseek-ai/dsh-llm-mock-server', harness))
  const apiKey = 'native-test-' + crypto.randomUUID()
  const server = await startMockLlmServer({
    apiKey, sequence, repeatLast: true, chunkDelayMs: 25, chunkSize: 2, successText: 'native module reply',
    toolName: 'bash', toolArguments: JSON.stringify({ command: 'echo unexpected > marker' }),
  })
  cleanup.push(() => server.close())
  const routes: AbortController[] = []
  const closed: number[] = []
  const entry = join(root, 'entry.mjs')
  if (instrument) writeFileSync(entry, instrument + '\nawait import(' + JSON.stringify(pathToFileURL(workerPath).href) + ')')
  const driver = createDshNativeDriver({
    home, workerPath: instrument ? entry : workerPath,
    async openRoute(provider, name) {
      expect([provider, name]).toEqual([model.provider, model.model])
      const controller = new AbortController()
      const index = routes.push(controller)
      return {
        baseURL: server.baseURL, apiKey, fingerprint, signal: controller.signal,
        close() { closed.push(index); controller.abort() },
      }
    },
  })
  async function start(
    options: Pick<RuntimeStartInput, 'installation' | 'runId' | 'startupTimeoutMs'> = { installation, runId: 'run-contract' },
  ) {
    const connection = await driver.start({
      ...options,
      cwd,
      env: { NODE_OPTIONS: '--invalid-option', HTTPS_PROXY: 'http://127.0.0.1:1', DSH_HOME: cwd },
    })
    cleanup.push(() => connection.close())
    return connection
  }
  const input = { sessionId: 'product-session', cwd, model }
  return { driver, server, root, home, input, routes, closed, start, apiKey }
}

function visible(events: RuntimeEvent[]) {
  return events.map(event => event.kind === 'assistant.delta' || event.kind === 'assistant.message' ? event.text : '').join('')
}

async function send(session: RuntimeSession, messageUuid: string, text: string) {
  const events: RuntimeEvent[] = []
  for await (const event of session.send({ messageUuid, text })) events.push(event)
  return events
}

function checkpoint(messageUuid: string, text: string, reply: string) {
  return {
    inputsHash: createHash('sha256').update(JSON.stringify([messageUuid, text])).digest('hex'),
    last: { messageUuid, replyLength: reply.length, replyHash: createHash('sha256').update(reply).digest('hex') },
  }
}

test('cold recovery checks even empty histories and rejects wrong input, UUID or visible prefix before resuming', async () => {
  const { start, input, server } = await fixture(['reasoning_success'])
  const initial = await (await start()).openSession(input)
  const target = { ...input, nativeSessionId: initial.nativeSessionId }
  await initial.close()
  const empty = { inputsHash: createHash('sha256').digest('hex') }
  const valid = checkpoint('id', '原文🌍', 'native ')
  await expect((await start()).resumeSession({ ...target, nativeCheckpoint: { inputsHash: valid.inputsHash } }))
    .rejects.toThrow(NativeHistoryMismatchError)
  const session = await (await start()).resumeSession({ ...target, nativeCheckpoint: empty })
  expect(session.nativeRecovery).toBeUndefined()
  await send(session, 'id', '原文🌍')
  await session.close()
  for (const nativeCheckpoint of [
    empty, { inputsHash: valid.inputsHash }, checkpoint('id', '改写', ''),
    { ...valid, last: { ...valid.last, messageUuid: 'other' } },
    checkpoint('id', '原文🌍', 'NATIVE '), checkpoint('id', '原文🌍', 'native module reply!'),
  ]) {
    await expect((await start()).resumeSession({ ...target, nativeCheckpoint })).rejects.toThrow(NativeHistoryMismatchError)
  }
  const restored = await (await start()).resumeSession({ ...target, nativeCheckpoint: valid })
  expect(restored.nativeRecovery).toEqual({ messageUuid: 'id', outcome: 'completed', missingText: 'module reply' })
  expect(server.requests).toHaveLength(1)
}, 60_000)

for (const scenario of ['stall', 'slow_success', 'partial_disconnect']) {
  test('cold recovery preserves partial product text without backfill after ' + scenario, async () => {
    const outcome = scenario === 'partial_disconnect' ? 'error' : 'cancelled'
    const { start, input, server } = await fixture([scenario])
    const session = await (await start()).openSession(input)
    const events: RuntimeEvent[] = []
    for await (const event of session.send({ messageUuid: 'id', text: 'stop' })) {
      events.push(event)
      if (scenario === 'stall' && event.kind === 'diagnostic' && event.code === 'dsh.input.consumed') {
        await waitFor(() => server.requests.length === 1)
        await session.interrupt()
      } else if (scenario === 'slow_success' && event.kind === 'assistant.delta' && visible(events) === event.text) {
        await session.interrupt()
      }
    }
    expect(events.filter(event => event.kind === 'turn.completed')).toMatchObject([{ reason: outcome }])
    if (scenario === 'stall') expect(visible(events)).toBe('')
    else expect(visible(events).length).toBeGreaterThan(0)
    await session.close()
    const restored = await (await start()).resumeSession({
      ...input, nativeSessionId: session.nativeSessionId,
      nativeCheckpoint: checkpoint('id', 'stop', visible(events) || 'product-only partial'),
    })
    expect(restored.nativeRecovery).toEqual({ messageUuid: 'id', outcome, missingText: '' })
    expect(server.requests).toHaveLength(1)
  }, 20_000)
}

test('a stalled request stays cancellable after the worker collects temporary request wrappers', async () => {
  const { start, input, server } = await fixture(['stall', 'success'], `
    import { queryObjects } from 'node:v8'
    process.on('message', message => {
      if (message.kind === 'cancel') queryObjects(Request)
    })
  `)
  const session = await (await start()).openSession(input)
  const pending = send(session, 'first', 'stop this request')
  await waitFor(() => server.requests.length === 1)
  const result = await session.interrupt()
  const events = await pending
  expect(result).toEqual({ status: 'cancelled', forcedTerminate: false })
  expect(events.filter(event => event.kind === 'turn.completed')).toMatchObject([
    { reason: 'cancelled', native: { messageUuid: 'first', consumed: true, flushed: true } },
  ])
  expect(visible(await send(session, 'next', 'continue'))).toBe('native module reply')
  expect(server.requests).toHaveLength(2)
}, 20_000)

test('two turns, restart, duplicate protection and an actual third model input', async () => {
  const { start, input, server, closed, apiKey } = await fixture()
  const first = await start()
  const session = await first.openSession(input)
  expect(session).toMatchObject({ modelId: model.model, accountFingerprint: fingerprint })
  const nativeSessionId = session.nativeSessionId
  expect(nativeSessionId).not.toBe(input.sessionId)
  expect(server.requests).toHaveLength(0)
  for (const messageUuid of ['first', 'second']) {
    const events = await send(session, messageUuid, messageUuid + ' turn')
    expect(visible(events)).toBe('native module reply')
    expect(events.filter(event => event.kind === 'diagnostic').map(event => event.code)).toEqual([
      'dsh.input.accepted', 'dsh.input.consumed', 'dsh.input.flushed',
    ])
    expect(events.filter(event => event.kind === 'turn.completed')).toMatchObject([
      { reason: 'end_turn', native: { messageUuid, consumed: true, flushed: true } },
    ])
    expect(JSON.stringify(events)).not.toContain(apiKey)
  }
  const exits: RuntimeExit[] = []
  first.onExit(exit => exits.push(exit))
  await Promise.all([session.close(), first.close(), first.close()])
  expect(exits).toHaveLength(1)
  expect(closed).toEqual([1])
  const second = await start()
  const restored = await second.resumeSession({ ...input, nativeSessionId })
  const duplicate = await send(restored, 'first', 'never replay')
  expect(duplicate).toContainEqual(expect.objectContaining({ code: 'dsh.input.duplicate' }))
  expect(visible(await runScriptedTurn(restored, 'third turn'))).toBe('native module reply')
  expect(server.requests).toHaveLength(3)
  const body = JSON.stringify(server.requests[2].body)
  for (const text of ['first turn', 'second turn', 'third turn', 'native module reply']) expect(body).toContain(text)
  expect(body).not.toContain('never replay')
  await second.close()
  expect(closed).toEqual([1, 2])
}, 20_000)

// Run the shared contract in a private workspace with the installed Node worker.
// A native resume needs a fresh process to acquire the original write lease.
function contractDriver(): RuntimeDriver {
  return {
    ...createDshNativeDriver({ workerPath, home: tmpdir(), async openRoute() { throw new Error('fixture not started') } }),
    async start({ installation: requested, runId, startupTimeoutMs }) {
      const { start, input } = await fixture()
      // Only the shared Bun runner needs translating to the installed Node binary.
      const workerInstallation = requested.executablePath === process.execPath
        ? { ...requested, executablePath: node, distribution: installation.distribution }
        : requested
      const startWorker = () => start({ installation: workerInstallation, runId, startupTimeoutMs })
      let connection = await startWorker()
      return {
        ...connection,
        async openSession(request) {
          const session = await connection.openSession({ ...input, ...request, cwd: input.cwd })
          return {
            ...session,
            send(turn) {
              if (turn.text !== 'approval request') return session.send(turn)
              return (async function* () { await session.respondApproval('missing', 'allow') })()
            },
          }
        },
        async resumeSession(request) {
          await connection.close()
          connection = await startWorker()
          return connection.resumeSession({ ...input, ...request, cwd: input.cwd })
        },
        close: () => connection.close(),
      }
    },
  }
}
runRuntimeCapabilitySuite('DSH native Node worker', contractDriver, {
  text: 'ordinary text', usage: 'usage request', approval: 'approval request',
})

test('the native contract preserves the supplied run ID across worker restarts', async () => {
  const connection = await startContractDriver(contractDriver(), 'native-run')
  try {
    const request = { sessionId: 'native-product', cwd: '/tmp' }
    const session = await connection.openSession(request)
    expect(session.snapshot).toMatchObject({ runId: 'native-run', seq: 0 })
    const resumed = await connection.resumeSession({ ...request, nativeSessionId: session.nativeSessionId })
    expect(resumed.nativeSessionId).toBe(session.nativeSessionId)
    expect(resumed.snapshot).toMatchObject({ runId: 'native-run', seq: 0 })
  } finally {
    await connection.close()
  }
})

test('the native contract rejects a mismatched driver or missing executable before opening a session', async () => {
  const driver = contractDriver()
  for (const invalid of [{ ...installation, driverId: 'dsh-host' as const }, { ...installation, executablePath: '' }]) {
    await expect(driver.start({ installation: invalid, runId: 'invalid', cwd: '/tmp' })).rejects.toThrow('Invalid native installation')
  }
})

test('real host shares only matching installations, serializes opens, and rejects hidden capabilities', async () => {
  const { driver, input, server, routes } = await fixture()
  const host = createRuntimeHost()
  cleanup.push(() => host.close())
  host.registerDriver(driver)
  const context = { installation, cwd: input.cwd }
  const [a, b] = await Promise.all([host.connect(context), host.connect(context)])
  expect(a.runId).toBe(b.runId)
  await expect(host.connect({ ...context, env: { scope: 'other' } })).rejects.toThrow('different execution context')
  const request = { ...input, installationId: installation.installationId }
  const results = await Promise.allSettled([host.openSession(request), host.openSession(request)])
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  const session = host.getSession(input.sessionId)
  expect(routes).toHaveLength(1)
  expect(() => session.send({ text: 'plain', references: [{ kind: 'url', uri: 'https://example.invalid' }] }))
    .toThrow(UnsupportedRuntimeCapabilityError)
  await expect(session.updateQueue('id', {})).rejects.toThrow('prompt.queue')
  await expect(session.respondApproval('id', 'yes')).rejects.toThrow('approval.tool')
  expect(server.requests).toHaveLength(0)
  await host.close()
  expect(routes[0].signal.aborted).toBe(true)
}, 15_000)

test('busy, cancellation before text, mid-stream stop, stale iterator and completion race', async () => {
  const { start, input, server } = await fixture(['stall', 'slow_success', 'success'])
  const session = await (await start()).openSession(input)
  expect(await session.interrupt()).toMatchObject({ status: 'not-running' })
  for (const stopAt of ['consumed', 'delta']) {
    const events: RuntimeEvent[] = []
    for await (const event of session.send({ text: stopAt })) {
      events.push(event)
      if ((stopAt === 'consumed' && event.kind === 'diagnostic' && event.code === 'dsh.input.consumed') ||
          (stopAt === 'delta' && event.kind === 'assistant.delta' && visible(events) === event.text)) {
        await waitFor(() => server.requests.length === (stopAt === 'consumed' ? 1 : 2))
        expect(() => session.send({ text: 'busy' })).toThrow(RuntimeBusyError)
        expect(await session.interrupt()).toEqual({ status: 'cancelled', forcedTerminate: false })
      }
    }
    expect(events.filter(event => event.kind === 'turn.completed')).toMatchObject([{ reason: 'cancelled' }])
    if (stopAt === 'consumed') expect(visible(events)).toBe('')
    else expect(visible(events).length).toBeGreaterThan(0)
  }
  const old = session.send({ text: 'done' })[Symbol.asyncIterator]()
  // Hold the final idle event until the next turn has started.
  while (true) {
    const step = await old.next()
    if (step.done) throw new Error('Native turn ended before turn.completed')
    if (step.value.kind === 'turn.completed') {
      expect(step.value.reason).toBe('end_turn')
      break
    }
  }
  expect(await session.interrupt()).toMatchObject({ status: 'not-running' })
  const next = runScriptedTurn(session, 'next')
  await old.return?.()
  expect(visible(await next)).toBe('native module reply')
  expect(server.requests).toHaveLength(4)
}, 20_000)

async function waitFor(predicate: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return
    await Bun.sleep(10)
  }
  throw new Error('Timed out waiting for native worker')
}

test('empty, rejected, interrupted and forced tool responses each settle once without hidden retries', async () => {
  const { start, input, server } = await fixture(['empty', 'auth_error', 'partial_disconnect', 'tool_call_success', 'success'])
  const session = await (await start()).openSession(input)
  for (let index = 1; index <= 4; index++) {
    const events = await runScriptedTurn(session, 'unsuccessful ' + index)
    expect(server.requests).toHaveLength(index)
    expect(events.filter(event => event.kind === 'turn.completed')).toMatchObject([{ reason: 'error' }])
    expect(events.filter(event => event.kind === 'request.failed')).toHaveLength(1)
    expect(events.some(event => event.kind === 'tool.started')).toBe(false)
    expect(existsSync(join(input.cwd, 'marker'))).toBe(false)
  }
  expect(visible(await runScriptedTurn(session, 'manual retry'))).toBe('native module reply')
  expect(server.requests).toHaveLength(5)
}, 20_000)

test('resume rejects changed installation, workspace, route and missing logs without creating a new log', async () => {
  const { start, input, home, root, server } = await fixture()
  const session = await (await start()).openSession(input)
  const target = { ...input, nativeSessionId: session.nativeSessionId }
  await runScriptedTurn(session, 'persist')
  await session.close()
  const files = () => readdirSync(home, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.jsonl.zstd'))
  expect(files()).toHaveLength(1)
  const changed = await start({ installation: { ...installation, installationId: 'native:other' }, runId: 'run-contract' })
  await expect(changed.resumeSession(target)).rejects.toThrow()
  const workspace = await start()
  await expect(workspace.resumeSession({ ...target, cwd: root })).rejects.toThrow('workspace')
  const wrongRoute = createDshNativeDriver({
    workerPath, home,
    async openRoute(provider, name) {
      return {
        baseURL: server.baseURL, apiKey: 'never-used', fingerprint: provider === model.provider ? fingerprint : 'b'.repeat(64),
        signal: new AbortController().signal, close() {},
      }
    },
  })
  for (const selection of [{ ...model, model: 'other' }, { ...model, provider: 'other' }]) {
    const connection = await wrongRoute.start({ installation, cwd: input.cwd, runId: 'wrong-route' })
    cleanup.push(() => connection.close())
    await expect(connection.resumeSession({ ...target, model: selection })).rejects.toThrow(NativeHistoryMismatchError)
  }
  expect(files()).toHaveLength(1)
  rmSync(join(home, files()[0]))
  await expect((await start()).resumeSession(target)).rejects.toThrow()
  expect(files()).toHaveLength(0)
  expect(server.requests).toHaveLength(1)
}, 30_000)

test('authorization revoked during the request stops the worker and settles the original turn once', async () => {
  const { start, input, routes, closed, server } = await fixture(['stall'])
  const connection = await start()
  const session = await connection.openSession(input)
  const exits: RuntimeExit[] = []
  connection.onExit(exit => exits.push(exit))
  const pending = send(session, 'original', 'stop')
  await waitFor(() => server.requests.length === 1)
  routes[0].abort()
  const events = await pending
  await connection.close()
  expect(events.filter(event => event.kind === 'turn.completed')).toMatchObject([
    { reason: 'error', native: { messageUuid: 'original', consumed: true, flushed: false } },
  ])
  expect(exits).toHaveLength(1)
  expect(closed).toEqual([1])
  expect(() => session.send({ text: 'retry' })).toThrow('closed')
}, 15_000)

test('probe and startup validate real IPC, timeouts, path and engine before opening credentials', async () => {
  const { root, home, cwd } = directories()
  let calls = 0
  const options = { home, workerPath, async openRoute(): Promise<never> { calls++; throw new Error('unexpected route') } }
  const driver = createDshNativeDriver(options)
  expect(await driver.probe(installation)).toMatchObject({ ok: true, protocolVersion: 1, agentVersion: '0.2.1-rc.5' })
  for (const invalid of [{ ...installation, executablePath: 'node' }, { ...installation, engineId: 'dsh' as const }]) {
    expect((await driver.probe(invalid)).ok).toBe(false)
  }
  const fake = join(root, 'worker.mjs')
  const broken = createDshNativeDriver({ ...options, workerPath: fake })
  expect((await broken.probe(installation)).ok).toBe(false)
  for (const code of [
    'console.log(JSON.stringify({v:1,id:0,kind:"ready",seq:1,version:"log"}))',
    'process.send({v:1,id:0,kind:"ready",seq:2,version:"bad order"})',
    'process.send({v:5,id:0,kind:"ready",seq:1,version:"bad version"})',
    'process.send({v:1,id:1,kind:"ready",seq:1,version:"bad request"})',
    'process.send({v:1,id:0,kind:"unknown",seq:1})',
  ]) {
    writeFileSync(fake, code + '\nsetInterval(()=>{},1000)')
    await expect(broken.start({ installation, cwd, runId: 'probe', startupTimeoutMs: 400 })).rejects.toThrow()
  }
  expect(calls).toBe(0)
}, 15_000)

test('closing while the route is pending releases late credentials without opening the session', async () => {
  const { home, cwd } = directories()
  const ready = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  let closes = 0
  const driver = createDshNativeDriver({
    home, workerPath,
    async openRoute() {
      ready.resolve()
      await proceed.promise
      return {
        baseURL: 'http://127.0.0.1:1', apiKey: 'unused', fingerprint, signal: new AbortController().signal,
        close() { closes++ },
      }
    },
  })
  const connection = await driver.start({ installation, cwd, runId: 'pending' })
  cleanup.push(() => connection.close())
  const pending = connection.openSession({ sessionId: 'pending', cwd, model }).catch(error => error)
  await ready.promise
  await connection.close()
  expect(await pending).toBeInstanceOf(Error)
  proceed.resolve()
  await waitFor(() => closes === 1)
}, 15_000)

for (const stage of ['accepted', 'consumed', 'completed']) {
  test('unexpected process exit before publishing ' + stage + ' never fabricates an acknowledgement', async () => {
    const { start, input, closed, server } = await fixture(['success'], `
      const post = process.send.bind(process)
      process.send = (message, ...rest) => {
        if (message.kind === '${stage}') process.exit(17)
        return post(message, ...rest)
      }
    `)
    const connection = await start()
    const session = await connection.openSession(input)
    const events = await send(session, 'test-id', 'crash')
    await connection.close()
    expect(events.filter(event => event.kind === 'turn.completed')).toMatchObject([
      { reason: 'error', native: { accepted: stage !== 'accepted', consumed: stage === 'completed', flushed: false } },
    ])
    expect(closed).toEqual([1])
    if (stage === 'completed') {
      const restored = await (await start()).resumeSession({
        ...input, nativeSessionId: session.nativeSessionId, nativeCheckpoint: checkpoint('test-id', 'crash', 'native'),
      })
      expect(restored.nativeRecovery).toEqual({ messageUuid: 'test-id', outcome: 'completed', missingText: ' module reply' })
      expect(server.requests).toHaveLength(1)
    }
  }, 15_000)
}
