import assert from 'node:assert/strict'
import { appendFileSync, copyFileSync, readFileSync, readdirSync, renameSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { createRuntimeHost } from '../../runtime/controlPlane.js'
import { NativeHistoryMismatchError, type RuntimeSession } from '../../runtime/contract.js'
import { registerNativeAgent, startNativeAgent } from '../nativeAgentRuntime.js'
import { nativeHistory } from '../nativeDelivery.js'
import { ProviderService } from '../providerService.js'
import { RUNTIME_TEXT_CHECKPOINT_CHARS, runtimeTurnOutput } from '../runtimeTurnOutput.js'
import { prepareRuntimeBinding } from '../sessionExecutionBinding.js'
import { SessionService } from '../sessionService.js'

const [action, stage, home] = process.argv.slice(2)
assert(home && home === process.env.HOME && process.env.CLAUDE_CONFIG_DIR === join(home, '.claude'))
const state = join(home, 'interrupted.json')
const sessions = new SessionService()
const fingerprint = 'a'.repeat(64)
const model = { provider: 'fixture', model: 'fixture-model' }
const messageUuid = 'unconfirmed-input'
const cold = action !== 'open'
const turn = stage.startsWith('turn-')
const prefix = 'a'.repeat(RUNTIME_TEXT_CHECKPOINT_CHARS)
const suffix = ' confirmed 尾段'
const saved = cold ? JSON.parse(readFileSync(state, 'utf8')) : undefined
const sessionId: string = cold ? saved.sessionId : (await sessions.createSession(home)).sessionId
const info = await sessions.getSessionLaunchInfo(sessionId)
assert(info)
const { filePath, workDir } = info
const product = () => readFileSync(filePath, 'utf8')
const original = product()
let expectedProduct = original

function nativeLogs() {
  return readdirSync(home, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.jsonl.zstd'))
    .map(file => [file, readFileSync(join(home, file), 'base64')])
}

function interrupt(at: string, nativeSessionId?: string) {
  if (cold || stage !== at) return
  assert(nativeSessionId)
  assert.equal(host.hasSession(sessionId), at === 'product-only' || turn)
  assert.equal(grants, 1)
  assert.equal(closes, 0)
  const native = nativeLogs()
  assert.equal(native.length, 1)
  assert(native[0][0].includes(nativeSessionId) && native[0][1])
  writeFileSync(state, JSON.stringify({
    sessionId, nativeSessionId, original, product: product(), native, at, pid: process.pid,
  }))
  // Leave the IPC connection open so the worker sees its owner disappear.
  process.exit(73)
}

// Interrupt at the service boundary while still using the production writer.
const append = sessions.appendSessionMetadata.bind(sessions)
sessions.appendSessionMetadata = async (...args) => {
  const id = args[1].executionBinding?.nativeSessionId
  interrupt('before-write', id)
  await append(...args)
  interrupt('after-write', id)
}
const host = createRuntimeHost({
  async prepareSession(installation, request) {
    const commit = await prepareRuntimeBinding(sessions, installation, request, fingerprint)
    assert(commit)
    return async (owner, current) => {
      interrupt('opened', owner.nativeSessionId)
      if (stage === 'replacement') {
        renameSync(filePath, filePath + '.original')
        copyFileSync(filePath + '.original', filePath)
      }
      await commit(owner, current)
    }
  },
})

const requested = Promise.withResolvers<void>()
const deliver = Promise.withResolvers<void>()
let grants = 0
let closes = 0

async function startMock() {
  const harness = join(import.meta.dir, '../../../../harness')
  const { startMockLlmServer } = await import(Bun.resolveSync('@deepseek-ai/dsh-llm-mock-server', harness))
  return startMockLlmServer({
    apiKey: 'fixture-only', sequence: ['success'], successText: prefix + suffix, chunkSize: prefix.length,
  })
}

const mock = turn ? await startMock() : undefined
const providers = new ProviderService()
providers.openNativeModelRoute = async (provider, name) => {
  assert.deepEqual({ provider, model: name }, model)
  grants++
  requested.resolve()
  if (stage === 'late-grant') await deliver.promise
  const controller = new AbortController()
  return {
    fingerprint, apiKey: 'fixture-only', baseURL: mock?.baseURL ?? 'http://127.0.0.1:1',
    signal: controller.signal, isBridgeCurrent: () => true,
    close() {
      closes++
      controller.abort()
    },
  }
}
const retired: string[] = []
const node = await registerNativeAgent(host, providers, id => retired.push(id))
assert(node)
const start = (launch = info) =>
  startNativeAgent(host, process.env.ECHOFLOW_TEST_NODE ?? node, sessionId, workDir, model, launch)

async function interruptTurn(owner: RuntimeSession, bindingBytes: number) {
  const output = runtimeTurnOutput(sessions, sessionId, owner, () => {}, () => host.hasSession(sessionId), messageUuid, true)
  const text = stage === 'turn-input-mismatch' ? 'changed' : 'fixture'
  for await (const event of host.send(sessionId, { messageUuid, text })) {
    if (event.kind === 'diagnostic') {
      assert.equal((event.native as { messageUuid: string }).messageUuid, messageUuid)
      if (event.code === 'dsh.input.accepted' || event.code === 'dsh.input.consumed') {
        const state = event.code === 'dsh.input.accepted' ? 'accepted' : 'consumed'
        await sessions.appendRuntimeMessage(sessionId, owner, { delivery: { messageUuid, state } })
      } else if (event.code === 'dsh.input.flushed') {
        await output.drain()
        assert.equal(mock.requests.length, 1)
        // The worker has committed the turn, but its completion hasn't reached the product.
        interrupt('turn-flushed', owner.nativeSessionId)
      }
    }
    output.consume(stage === 'turn-reply-mismatch' && event.kind === 'assistant.delta'
      ? { ...event, text: event.text.replace(/^a/, 'b') } : event)
  }
  const result = await output.finish(false)
  assert(result.completed && result.saved)
  assert.equal(mock.requests.length, 1)
  interrupt('turn-written', owner.nativeSessionId)
  await sessions.appendRuntimeMessage(sessionId, owner, { delivery: { messageUuid, state: 'completed' } })
  // Simulate a product copy ending at the binding, or inside the terminal receipt.
  if (stage === 'turn-native-only') truncateSync(filePath, bindingBytes)
  if (stage === 'turn-torn-product') truncateSync(filePath, Buffer.byteLength(product()) - 2)
  interrupt(stage, owner.nativeSessionId)
}

async function verifyTurn() {
  assert.equal(info.executionBinding?.nativeSessionId, saved.nativeSessionId)
  if (stage === 'turn-native-only') {
    assert.equal(info.transcriptMessageCount, 0)
    assert.equal(info.runtimeTail, undefined)
    assert.equal(await sessions.getNativeDelivery(sessionId, messageUuid), undefined)
    await assert.rejects(start(), NativeHistoryMismatchError)
    assert.equal(grants, 1)
    assert.deepEqual(nativeLogs(), saved.native)
    return
  }
  const partial = stage === 'turn-flushed' && action === 'cold'
  const pending = partial || stage === 'turn-written'
  assert.equal(info.transcriptMessageCount, partial ? 2 : 3)
  assert(info.runtimeTail && !info.runtimeTail.inherited)
  if (stage === 'turn-torn-product') {
    await assert.rejects(sessions.getNativeDelivery(sessionId, messageUuid), NativeHistoryMismatchError)
    await assert.rejects(start(), NativeHistoryMismatchError)
    assert.equal(grants, 0)
    assert.deepEqual(nativeLogs(), saved.native)
    return
  }
  assert.equal(info[nativeHistory]?.last?.state, pending ? 'consumed' : 'completed')
  if (stage === 'turn-torn-native' || stage.endsWith('-mismatch')) {
    if (stage === 'turn-torn-native') {
      // Keep the last turn complete. Only the next compressed frame is torn.
      const log = join(home, saved.native[0][0])
      appendFileSync(log, readFileSync(log).subarray(0, 4))
    }
    const before = nativeLogs()
    await assert.rejects(start(), NativeHistoryMismatchError)
    assert.equal(grants, 1)
    assert.deepEqual(nativeLogs(), before)
    return
  }

  const owner = await start()
  assert.equal(owner.nativeSessionId, saved.nativeSessionId)
  assert.deepEqual(owner.nativeRecovery, { messageUuid, outcome: 'completed', missingText: partial ? suffix : '' })
  const recovered = pending || action === 'reopen'
  const receipt = { messageUuid, state: 'completed', ...(recovered && { recovered: true }) }
  assert.deepEqual(await sessions.getNativeDelivery(sessionId, messageUuid), receipt)
  const settled = product()
  assert(settled.startsWith(original))
  if (pending) {
    const appended = settled.slice(original.length).trimEnd().split('\n').map(line => JSON.parse(line).type)
    assert.deepEqual(appended, partial ? ['assistant', 'native-delivery'] : ['native-delivery'])
    expectedProduct = settled
  }
  const records = settled.trimEnd().split('\n').map(line => JSON.parse(line))
  const messages = records.filter(row => row.type === 'user' || row.type === 'assistant')
  assert.deepEqual(messages.map(row => row.type), ['user', 'assistant', 'assistant'])
  const ids = messages.map(row => row.uuid)
  assert.equal(ids[0], messageUuid)
  assert.equal(messages[0].message.content, 'fixture')
  assert.equal(new Set(ids).size, 3)
  assert.deepEqual(messages.map(row => row.parentUuid), [null, ids[0], ids[1]])
  assert.equal(info.runtimeTail?.uuid, ids[partial ? 1 : 2])
  assert.deepEqual(messages.slice(1).flatMap(row => row.message.content.map((block: { text: string }) => block.text)), [prefix, suffix])
  assert.deepEqual(records.filter(row => row.type === 'native-delivery').map(row => row.state),
    ['prepared', 'accepted', 'consumed', 'completed'])
  const launch = await sessions.getSessionLaunchInfo(sessionId)
  assert.equal(launch?.runtimeTail?.uuid, ids[2])
  assert.deepEqual(launch?.executionBinding, info.executionBinding)
  assert.deepEqual((await sessions.getSessionMessages(sessionId)).map(row => row.id), ids)

  const beforeReplay = nativeLogs()
  for (const state of ['accepted', 'consumed', 'completed', 'prepared'] as const) {
    await assert.rejects(sessions.appendRuntimeMessage(sessionId, owner, { delivery: { messageUuid, state } }), NativeHistoryMismatchError)
  }
  await assert.rejects(sessions.appendNativeInput(sessionId, owner, { text: 'fixture', uuid: messageUuid }, () => 'writing'),
    { statusCode: 409 })
  const duplicate: string[] = []
  for await (const event of host.send(sessionId, { text: 'never replay', messageUuid })) {
    if (event.kind === 'session.state') continue
    if (event.kind === 'diagnostic') duplicate.push(event.code)
    else if (event.kind === 'turn.completed') duplicate.push(event.reason)
    else assert.fail('Unexpected replay event: ' + event.kind)
  }
  assert.deepEqual(duplicate, ['dsh.input.duplicate', 'error'])
  assert.deepEqual(nativeLogs(), beforeReplay)
  await host.closeSession(sessionId, true)
  assert.equal(grants, 1)
  if (partial) {
    writeFileSync(state, JSON.stringify({ ...saved, pid: process.pid, product: settled, native: nativeLogs() }))
  }
}

async function verifyCold() {
  assert.notEqual(saved.pid, process.pid)
  assert.equal(saved.at, stage)
  assert.equal(original, saved.product)
  assert.deepEqual(nativeLogs(), saved.native)
  if (turn) return verifyTurn()
  assert.equal(info.transcriptMessageCount, stage === 'product-only' ? 1 : 0)
  assert.equal(info.runtimeTail?.uuid, stage === 'product-only' ? messageUuid : undefined)
  if (stage === 'opened' || stage === 'before-write') {
    assert.equal(info.executionBinding, undefined)
    assert.equal(original, saved.original)
    assert.equal(grants, 0)
    return
  }
  assert(original.startsWith(saved.original))
  assert.equal(info.executionBinding?.nativeSessionId, saved.nativeSessionId)
  const history = info[nativeHistory]
  assert(history)
  if (stage === 'product-only') {
    assert.equal(history.last?.state, 'unknown')
    await assert.rejects(start(), NativeHistoryMismatchError)
    assert.deepEqual(nativeLogs(), saved.native)
  } else {
    // A single appended metadata record must identify the already opened worker.
    const entry = JSON.parse(original.slice(saved.original.length))
    assert.equal(entry.executionBinding.nativeSessionId, saved.nativeSessionId)
    for (const snapshot of [undefined, { ...history, checkpoint: { inputsHash: '0'.repeat(64) } }]) {
      await assert.rejects(start({ ...info, [nativeHistory]: snapshot }), NativeHistoryMismatchError)
      assert(!host.hasSession(sessionId))
      assert.equal(grants, 0)
      assert.equal(product(), original)
      assert.deepEqual(nativeLogs(), saved.native)
    }
    assert.equal((await start()).nativeSessionId, saved.nativeSessionId)
    await host.closeSession(sessionId, true)
  }
  assert.equal(grants, 1)
}

try {
  if (cold) {
    await verifyCold()
  } else if (stage === 'late-grant') {
    const pending = assert.rejects(start(), /Native connection closed/)
    await Promise.race([requested.promise, pending])
    await host.close()
    await pending
    deliver.resolve()
    // Drain the route promise reactions before counting closes.
    await setImmediate()
    assert.deepEqual(nativeLogs(), [])
    assert.equal(grants, 1)
  } else if (stage === 'replacement') {
    await assert.rejects(start(), { statusCode: 409 })
    assert.equal(readFileSync(filePath + '.original', 'utf8'), original)
    assert.equal(grants, 1)
  } else {
    const owner = await start()
    assert(stage === 'product-only' || turn)
    const bindingBytes = Buffer.byteLength(product())
    // Interrupt after product persistence, before any dispatch to the worker.
    await sessions.appendRuntimeMessage(sessionId, owner, { delivery: { messageUuid, state: 'prepared' } })
    await sessions.appendNativeInput(sessionId, owner, { text: 'fixture', uuid: messageUuid }, () => 'writing')
    interrupt('product-only', owner.nativeSessionId)
    await interruptTurn(owner, bindingBytes)
  }
  assert(!host.hasSession(sessionId))
  assert.equal(product(), expectedProduct)
  if (turn) {
    assert.equal(mock.requests.length, 0)
    assert.deepEqual(retired, grants ? [sessionId] : [])
  }
  assert.equal(closes, grants, 'each issued route must be released exactly once')
} finally {
  await host.close()
  await mock?.close()
}
