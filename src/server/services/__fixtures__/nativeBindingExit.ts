import assert from 'node:assert/strict'
import { copyFileSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { createRuntimeHost } from '../../runtime/controlPlane.js'
import { NativeHistoryMismatchError } from '../../runtime/contract.js'
import { registerNativeAgent, startNativeAgent } from '../nativeAgentRuntime.js'
import { nativeHistory } from '../nativeDelivery.js'
import { ProviderService } from '../providerService.js'
import { prepareRuntimeBinding } from '../sessionExecutionBinding.js'
import { SessionService } from '../sessionService.js'

const [action, stage, home] = process.argv.slice(2)
assert(home && home === process.env.HOME && process.env.CLAUDE_CONFIG_DIR === join(home, '.claude'))
const state = join(home, 'interrupted.json')
const sessions = new SessionService()
const fingerprint = 'a'.repeat(64)
const model = { provider: 'fixture', model: 'fixture-model' }
const messageUuid = 'unconfirmed-input'
const cold = action === 'cold'
const saved = cold ? JSON.parse(readFileSync(state, 'utf8')) : undefined
const sessionId: string = cold ? saved.sessionId : (await sessions.createSession(home)).sessionId
const info = await sessions.getSessionLaunchInfo(sessionId)
assert(info)
const { filePath, workDir } = info
const product = () => readFileSync(filePath, 'utf8')
const original = product()

function nativeLogs() {
  return readdirSync(home, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.jsonl.zstd'))
    .map(file => [file, readFileSync(join(home, file), 'base64')])
}

function interrupt(at: string, nativeSessionId?: string) {
  if (cold || stage !== at) return
  assert(nativeSessionId)
  assert.equal(host.hasSession(sessionId), at === 'product-only')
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
const providers = new ProviderService()
providers.openNativeModelRoute = async (provider, name) => {
  assert.deepEqual({ provider, model: name }, model)
  grants++
  requested.resolve()
  if (stage === 'late-grant') await deliver.promise
  const controller = new AbortController()
  return {
    fingerprint, apiKey: 'fixture-only', baseURL: 'http://127.0.0.1:1',
    signal: controller.signal, isBridgeCurrent: () => true,
    close() {
      closes++
      controller.abort()
    },
  }
}
const node = await registerNativeAgent(host, providers, () => {})
assert(node)
const start = (launch = info) =>
  startNativeAgent(host, process.env.ECHOFLOW_TEST_NODE ?? node, sessionId, workDir, model, launch)

async function verifyCold() {
  assert.notEqual(saved.pid, process.pid)
  assert.equal(saved.at, stage)
  assert.equal(original, saved.product)
  assert.deepEqual(nativeLogs(), saved.native)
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
    assert.equal(stage, 'product-only')
    // Interrupt after product persistence, before any dispatch to the worker.
    await sessions.appendRuntimeMessage(sessionId, owner, { delivery: { messageUuid, state: 'prepared' } })
    await sessions.appendNativeInput(sessionId, owner, { text: 'fixture', uuid: messageUuid }, () => 'writing')
    interrupt('product-only', owner.nativeSessionId)
  }
  assert(!host.hasSession(sessionId))
  assert.equal(product(), original)
  assert.equal(closes, grants, 'each issued route must be released exactly once')
} finally {
  await host.close()
}
