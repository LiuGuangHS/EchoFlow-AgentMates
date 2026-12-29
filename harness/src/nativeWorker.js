// A single Node process owns one Cordis root, one model route and one agent.
// The IPC channel is independent of library stdout/stderr and never carries SDK objects.
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkNodeFloor } from './nodeFloor.js'

const root = fileURLToPath(new URL('../', import.meta.url))
// 4 MiB of user input plus the driver's IPC envelope.
const maxFrameBytes = 4 * 1024 * 1024 + 4096
const provider = 'echoflow'
const delivered = new Set()
const lifetime = new AbortController()
let seq = 0
let lastRequest = 0
let ctx
let adapter
let handle
let opening
let opened = false
let active
let endpoint
let closing

// pi-ai uses fetch for Messages. Pin the destination even on redirects and
// allow exactly one model request for the consumed input, including on errors.
const fetchModel = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init)
  if (!active?.consumed || active.modelRequest || request.method !== 'POST' ||
      (request.url !== endpoint && request.url !== endpoint + '?beta=true')) {
    throw new Error('Native model request denied')
  }
  active.modelRequest = request
  return fetchModel(request, { redirect: 'error' })
}

function post(kind, id, data = {}) {
  if (!process.connected) return
  const frame = { v: 1, seq: ++seq, id, kind, ...data }
  if (Buffer.byteLength(JSON.stringify(frame)) > maxFrameBytes) throw new Error('Oversized native frame')
  process.send(frame, error => { if (error) void stop(1) })
}

function stop(code) {
  if (closing) return closing
  lifetime.abort()
  closing = (async () => {
    handle?.agent.cancel({ kind: 'disposed' })
    await Promise.allSettled([opening, active?.finished])
    try {
      await handle?.dispose()
    } finally {
      await ctx?.fiber.dispose()
    }
  })().then(() => process.exit(code), () => process.exit(1))
  return closing
}

function fail(code) {
  if (closing) return
  post('fatal', lastRequest, { code })
  void stop(1)
}

function version() {
  const read = path => JSON.parse(readFileSync(join(root, path), 'utf8'))
  const { packages } = read('package-lock.json')
  const expected = packages['node_modules/@deepseek-ai/dsh-base'].version
  for (const name of ['base', 'app-boot', 'agent-loop', 'session-persistence-jsonl', 'llm', 'llm-pi-ai']) {
    const path = 'node_modules/@deepseek-ai/dsh-' + name
    if (packages[path].version !== expected || read(path + '/package.json').version !== expected) {
      throw new Error('DSH version mismatch')
    }
  }
  return expected
}

function validId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 &&
    value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value)
}

function validRoute({ baseURL, apiKey, model, binding, nativeSessionId }) {
  if (!validId(model) || !validId(apiKey) || typeof binding !== 'string' || !/^[0-9a-f]{64}$/.test(binding) ||
      typeof baseURL !== 'string' || (nativeSessionId !== undefined && !validId(nativeSessionId))) return false
  const url = URL.parse(baseURL)
  return url?.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname) &&
    url.port && !url.username && !url.password && !url.search && !url.hash
}

async function flush() {
  if (!await ctx.sessions.flush(handle.agent.session)) throw new Error('No native durability acknowledgement')
}

// Bind even an empty log to the original execution identity without storing a
// second transcript or the ephemeral route. A new connection can rotate its key.
function sessionId({ binding, model, nativeSessionId }) {
  const nonce = nativeSessionId === undefined ? randomUUID() : nativeSessionId.split('.')[0]
  const digest = createHash('sha256').update(JSON.stringify([nonce, binding, model, process.cwd()])).digest('hex')
  const id = nonce + '.' + digest
  if (!/^[0-9a-f-]{36}$/.test(nonce) || (nativeSessionId !== undefined && nativeSessionId !== id)) {
    throw new Error('Native session identity mismatch')
  }
  return id
}

class HistoryMismatch extends Error {}

function checkHistory(matches) {
  if (!matches) throw new HistoryMismatch()
}

function inputText(message) {
  const [block] = message.content
  checkHistory(message.role === 'user' && message.source.kind === 'user' && validId(message.id) &&
    message.content.length === 1 && block.type === 'text' && block.text.trim())
  return block.text
}

function isToolChunk(chunk) {
  return chunk.type === 'tool-call-delta' || chunk.blockType === 'tool-call' || chunk.block?.type === 'tool-call'
}

function recoveryFor(checkpoint, inputs, last) {
  if (checkpoint === undefined) return
  checkHistory(checkpoint.inputsHash === inputs.digest('hex'))
  if (!last) {
    checkHistory(checkpoint.last === undefined)
    return
  }
  const { messageUuid, replyHash, replyLength } = checkpoint.last
  checkHistory(messageUuid === last.id && Number.isSafeInteger(replyLength) && replyLength >= 0 &&
    typeof replyHash === 'string' && /^[0-9a-f]{64}$/.test(replyHash))
  const { outcome, text } = last
  // Failed streams may have published deltas without a durable assistant message.
  if (outcome === 'completed' || text || replyLength === 0) {
    checkHistory(replyLength <= text.length &&
      createHash('sha256').update(text.slice(0, replyLength)).digest('hex') === replyHash)
  }
  return { messageUuid, outcome, missingText: outcome === 'completed' ? text.slice(replyLength) : '' }
}

async function verifyHistory(id, model, checkpoint) {
  // The pinned JSONL backend's read handle hides torn frames. Inspect the same
  // read-only snapshot it loads, before a writer can repair or migrate it.
  const { meta, events, tornTruncateTo } = await ctx.sessionPersistence.requireStoredLog(id)
  checkHistory(meta.cwd === process.cwd() && meta.id === id && tornTruncateTo === undefined)
  const inputs = createHash('sha256')
  let pending
  let turn
  let last
  let sessionUsage
  let hasHeader = false
  for (const { type, data } of events) {
    if (type === 'agent/inbox/spliced') {
      checkHistory(data.target === 'next-turn' && data.start === 0)
      if (data.removedCount) {
        checkHistory(data.removedCount === 1 && pending && turn && !data.inserted.length)
        turn.input = pending
        pending = undefined
      } else {
        checkHistory(!pending && !turn && data.inserted.length === 1)
        const [message] = data.inserted
        checkHistory(!delivered.has(message.id))
        pending = { id: message.id, text: inputText(message) }
        delivered.add(message.id)
      }
    } else if (type === 'turn/start') {
      checkHistory(!turn && pending)
      turn = { number: data.turn, text: '' }
    } else if (type === 'step/start') {
      checkHistory(turn?.input && data.turn === turn.number && data.step === 1 && !turn.step)
      turn.step = data.step
    } else if (type === 'user/message' && data.source.kind === 'user') {
      checkHistory(turn?.step && !turn.id && data.id === turn.input.id && inputText(data) === turn.input.text)
      turn.id = data.id
      inputs.update(JSON.stringify([data.id, turn.input.text]))
    } else if (type === 'request/header' || type === 'request/context') {
      const config = type === 'request/header' ? data.header.config : data
      checkHistory(config.model === model && config.provider === provider && !data.header?.tools?.length)
      if (type === 'request/header') hasHeader = true
    } else if (type === 'assistant/attempt' || type === 'assistant/message') {
      checkHistory(turn?.id && !turn.answered && !turn.ended && hasHeader &&
        data.turn === turn.number && data.step === turn.step)
      // DSH records both Stop and a rejected tool as aborted. The attempt stream
      // retains the tool even when the interrupted message has only a text prefix.
      turn.tool ||= data.stream?.some(record =>
        record.type === 'tool-call-chunks' || (record.type === 'chunk' && isToolChunk(record.chunk)))
      if (type === 'assistant/attempt') continue
      const { source, content } = data.message
      checkHistory(source.kind === 'model' && source.provider === provider && source.model === model)
      turn.answered = true
      turn.interrupted = data.interrupted
      for (const block of content) {
        checkHistory((block.type === 'text' || block.type === 'reasoning') && typeof block.text === 'string')
        if (block.type === 'text') turn.text += block.text
      }
      if (data.usage) {
        const { inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0 } = data.usage
        sessionUsage ??= { inputTokens: 0, outputTokens: 0 }
        sessionUsage.inputTokens += inputTokens + cacheReadTokens + cacheWriteTokens
        sessionUsage.outputTokens += outputTokens
      }
    } else if (type === 'step/end') {
      checkHistory(turn?.id && !turn.ended && data.turn === turn.number && data.step === turn.step)
      turn.ended = true
    } else if (type === 'turn/end') {
      checkHistory(turn?.ended && data.turn === turn.number)
      const { kind } = data.reason
      checkHistory(['completed', 'aborted', 'error', 'max-tokens'].includes(kind))
      if (kind === 'completed') checkHistory(turn.answered && !turn.interrupted)
      let outcome = 'error'
      if (kind === 'aborted' && !turn.tool) outcome = 'cancelled'
      if (kind === 'completed' && !turn.tool && turn.text) outcome = 'completed'
      last = { id: turn.id, text: turn.text, outcome }
      turn = undefined
    }
  }
  checkHistory(!turn && !pending)
  return { length: events.length, sessionUsage, nativeRecovery: recoveryFor(checkpoint, inputs, last) }
}

async function open(request) {
  const { model, apiKey, baseURL, nativeSessionId, nativeCheckpoint } = request
  let id
  let history
  try {
    id = sessionId(request)
    if (nativeSessionId !== undefined) history = await verifyHistory(id, model, nativeCheckpoint)
    else checkHistory(nativeCheckpoint === undefined)
  } catch {
    throw new HistoryMismatch()
  }
  const { createLaunchEnvironmentSnapshot } = await import('@deepseek-ai/dsh-launch-environment')
  ctx.provide('launchEnvironment', createLaunchEnvironmentSnapshot([
    { source: 'process', values: { ECHOFLOW_NATIVE_TOKEN: apiKey } },
  ]))
  const base = baseURL.replace(/\/+$/, '')
  endpoint = new URL(base + '/v1/messages').href
  await ctx.plugin(adapter, {
    providers: {
      [provider]: {
        displayName: 'EchoFlow', api: 'anthropic-messages', baseURL: base, apiKeyEnv: 'ECHOFLOW_NATIVE_TOKEN',
        models: [{ id: model, name: model }],
      },
    },
  })
  const providers = ctx.llm.listProviders()
  const models = await ctx.llm.listModels(provider)
  if (providers.length !== 1 || providers[0].id !== provider || models.length !== 1 || models[0].id !== model) {
    throw new Error('Invalid native model catalog')
  }
  const options = { agentOptions: { provider, model }, signal: lifetime.signal }
  handle = nativeSessionId === undefined
    ? await ctx.agents.create({ ...options, sessionId: id, meta: { cwd: process.cwd() } })
    : await ctx.agents.resume({
      ...options, resumeSessionId: id,
      setup(_ctx, agent) {
        // DSH can append session/end-seed while constructing the live session.
        // firstLiveSeq is the length loaded from storage before that marker.
        checkHistory(agent.session.firstLiveSeq === history.length)
      },
    })
  const { agent } = handle
  if (agent.session.id !== id || agent.ctx.tools.schemas().length || agent.inbox.hasPending) {
    throw new Error('Invalid native agent')
  }
  await flush()
  if (closing) return
  opened = true
  post('opened', request.id, { nativeSessionId: id, sessionUsage: history?.sessionUsage, nativeRecovery: history?.nativeRecovery })
}

function observe(turn, event) {
  const { type, data } = event
  if (type === 'turn/start') turn.number = data.turn
  if (type === 'step/start' && data.turn === turn.number) turn.step = data.step
  if (type === 'user/message' && turn.step && !turn.consumed && data.source.kind === 'user' && data.id === turn.messageUuid) {
    turn.consumed = true
    post('consumed', turn.id, { messageUuid: data.id, turn: turn.number, step: turn.step })
  }
  if (type === 'turn/end' && data.turn === turn.number) turn.end = data.reason
  if (!turn.consumed || type !== 'assistant/message' || data.turn !== turn.number || data.step !== turn.step) return
  for (const [kind, blockType] of [['thinking', 'reasoning'], ['delta', 'text']]) {
    const full = data.message.content.filter(block => block.type === blockType).map(block => block.text).join('')
    const prior = turn[kind]
    if (!full.startsWith(prior)) turn.inconsistent = true
    else if (full.length > prior.length) {
      post(kind, turn.id, { text: full.slice(prior.length) })
      turn[kind] = full
    }
  }
  if (data.usage) {
    const { inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0 } = data.usage
    post('usage', turn.id, { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens })
  }
}

function stream(turn, frame) {
  if (!turn.consumed || turn.end) return
  if (frame.type === 'start' && frame.turn === turn.number && frame.step === turn.step) turn.attempt = frame.attemptId
  if (frame.type !== 'chunk' || frame.attemptId !== turn.attempt) return
  const { chunk } = frame
  if (isToolChunk(chunk)) {
    turn.tool = true
    handle.agent.cancel({ kind: 'user' })
    return
  }
  if (chunk.type !== 'text-delta' && chunk.type !== 'reasoning-delta') return
  const kind = chunk.type === 'text-delta' ? 'delta' : 'thinking'
  turn[kind] += chunk.text
  post(kind, turn.id, { text: chunk.text })
}

function reasonFor(turn) {
  if (turn.tool || turn.inconsistent) return 'error'
  if (turn.end?.kind === 'aborted' || (!turn.number && turn.cancelled)) return 'cancelled'
  if (!turn.consumed) return 'error'
  if (turn.end?.kind === 'max-tokens') return 'max_tokens'
  return turn.end?.kind === 'completed' && turn.delta ? 'end_turn' : 'error'
}

async function followup(turn, text) {
  const { agent } = handle
  const offSession = agent.ctx.on('session/event', (session, event) => {
    if (session === agent.session) observe(turn, event)
  })
  const offStream = agent.ctx.on('agent/assistant-stream', ({ frame }) => stream(turn, frame))
  try {
    // DSH persists the same identity in the inbox and user/message. Capture it
    // before followup, which can publish synchronously while waking the agent.
    delivered.add(turn.messageUuid)
    agent.followup({
      id: turn.messageUuid, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }],
    })
    post('accepted', turn.id, { messageUuid: turn.messageUuid })
    await agent.whenIdle()
    await flush()
    post('completed', turn.id, {
      reason: reasonFor(turn), flushed: Boolean(turn.consumed && turn.end), tool: Boolean(turn.tool),
    })
  } finally {
    offStream()
    offSession()
    active = undefined
  }
}

function receive(request) {
  if (closing) return
  if (request?.v !== 1 || request.id !== lastRequest + 1 ||
      Buffer.byteLength(JSON.stringify(request)) > maxFrameBytes) return fail('protocol')
  lastRequest = request.id
  if (request.kind === 'close') return void stop(0)
  if (request.kind === 'open' && !opening && validRoute(request)) {
    opening = open(request).catch(error => fail(error instanceof HistoryMismatch ? 'history' : 'open'))
    return
  }
  if (request.kind === 'cancel' && opened && Number.isSafeInteger(request.target) &&
      request.target > 1 && request.target < request.id) {
    if (active?.id === request.target && !active.end) {
      active.cancelled = true
      handle.agent.cancel({ kind: 'user' })
    }
    return
  }
  if (request.kind !== 'send' || !opened || active || !validId(request.messageUuid) ||
      typeof request.text !== 'string' || !request.text.trim()) return fail('protocol')
  const { id, messageUuid, text } = request
  if (delivered.has(messageUuid)) return post('duplicate', id, { messageUuid })
  const turn = { id, messageUuid, delta: '', thinking: '' }
  active = turn
  turn.finished = followup(turn, text).catch(() => fail('settlement'))
}

async function start() {
  if (!process.send || !process.env.DSH_HOME || !isAbsolute(process.env.DSH_HOME)) process.exit(1)
  if (process.versions.bun || !checkNodeFloor(process.versions.node, [24, 9, 0]).ok) return fail('node')
  process.on('disconnect', () => void stop(1))
  process.on('SIGTERM', () => void stop(1))
  const installed = version()
  const { bootEchoFlowNativeAgent } = await import('./boot.js')
  adapter = await import('@deepseek-ai/dsh-llm-pi-ai')
  const booted = await bootEchoFlowNativeAgent({ home: process.env.DSH_HOME, restricted: true })
  ctx = booted.ctx
  if (!ctx.get('agentLoop') || !ctx.get('sessionPersistence') || ctx.llm.listProviders().length) return fail('profile')
  process.on('message', receive)
  post('ready', 0, { version: installed })
}

start().catch(() => fail('startup'))
