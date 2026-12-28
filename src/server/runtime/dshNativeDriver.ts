import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { z } from 'zod/v4'
import { dshHostCapabilities } from './capabilitySnapshot.js'
import {
  NativeHistoryMismatchError, RuntimeBusyError, RuntimeStartupError, UnsupportedRuntimeCapabilityError,
  type ResumeSessionInput,
  type InterruptResult, type NewSessionInput, type RuntimeConnection, type RuntimeDriver,
  type RuntimeEvent, type RuntimeEventBody, type RuntimeExit, type RuntimeSession,
  type RuntimeSnapshot, type RuntimeStartInput, type UserTurn,
} from './contract.js'
import { createEventStamper } from './eventStamp.js'

type NativeRoute = {
  baseURL: string
  apiKey: string
  fingerprint: string
  signal: AbortSignal
  isBridgeCurrent?(): boolean
  close(): void
}

type NativeOptions = {
  workerPath: string
  home: string
  openRoute: (providerId: string, modelId: string) => Promise<NativeRoute>
}

export const nativeMessageBytes = 4 * 1024 * 1024
// The worker frame also carries a sequence number, operation and message UUID.
const maxFrameBytes = nativeMessageBytes + 4096
const identity = z.string().min(1).max(512).regex(/^[^\u0000-\u001f\u007f]+$/).refine(id => id.trim() === id)
const counter = z.int().nonnegative()
const workerFrame = z.intersection(
  z.object({ v: z.literal(1), seq: z.int().positive(), id: counter }),
  z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('ready'), version: identity }),
    z.object({
      kind: z.literal('opened'), nativeSessionId: identity,
      nativeRecovery: z.object({
        messageUuid: identity, outcome: z.enum(['completed', 'cancelled', 'error']), missingText: z.string(),
      }).optional(),
      sessionUsage: z.object({ inputTokens: counter, outputTokens: counter }).optional(),
    }),
    z.object({ kind: z.literal('fatal'), code: z.enum(['node', 'profile', 'startup', 'protocol', 'open', 'history', 'settlement']) }),
    z.object({ kind: z.literal('duplicate'), messageUuid: identity }),
    z.object({ kind: z.literal('accepted'), messageUuid: identity }),
    z.object({ kind: z.literal('consumed'), messageUuid: identity, turn: z.int().positive(), step: z.int().positive() }),
    z.object({ kind: z.literal('delta'), text: z.string() }),
    z.object({ kind: z.literal('thinking'), text: z.string() }),
    z.object({ kind: z.literal('usage'), inputTokens: counter, outputTokens: counter, cacheReadTokens: counter, cacheWriteTokens: counter }),
    z.object({
      kind: z.literal('completed'), reason: z.enum(['end_turn', 'error', 'cancelled', 'max_tokens']),
      flushed: z.boolean(), tool: z.boolean(),
    }),
  ]),
)
type Frame = z.infer<typeof workerFrame>
type Opened = Extract<Frame, { kind: 'opened' }>
type Reason = Extract<RuntimeEvent, { kind: 'turn.completed' }>['reason']

function capabilities() {
  const result = dshHostCapabilities()
  result.session.list = { state: 'unsupported', source: 'protocol-baseline' }
  result.prompt.queue = { state: 'unsupported', source: 'protocol-baseline' }
  result.observability.contextPressure = { state: 'unsupported', source: 'protocol-baseline' }
  result.observability.usage = { state: 'native', source: 'protocol-baseline' }
  return result
}

function environment(home: string, executable: string) {
  const profile = join(home, 'user')
  return {
    PATH: dirname(executable),
    ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }),
    HOME: profile, USERPROFILE: profile, CLAUDE_CONFIG_DIR: join(profile, 'claude'),
    APPDATA: join(profile, 'AppData', 'Roaming'), LOCALAPPDATA: join(profile, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(profile, 'config'), XDG_DATA_HOME: join(profile, 'data'),
    XDG_CACHE_HOME: join(profile, 'cache'), XDG_STATE_HOME: join(profile, 'state'),
    DSH_HOME: home, DSH_AGENTS_HOME: join(home, 'agents'), DSH_TELEMETRY_DISABLED: '1',
  }
}

function digest(values: string[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex')
}

function newTurn(id: number, messageUuid: string, stamp: ReturnType<typeof createEventStamper>, snapshot: RuntimeSnapshot) {
  let output!: ReadableStreamDefaultController<RuntimeEvent>
  const reader = new ReadableStream<RuntimeEvent>({
    start(controller) { output = controller },
  }).getReader()
  const finished = Promise.withResolvers<Reason>()
  let accepted = false
  let consumed = false
  let done = false
  let turn: number | undefined
  let step: number | undefined
  function emit(body: RuntimeEventBody) {
    const event = stamp(body, body.kind === 'session.state' ? 'echoflow' : 'engine')
    snapshot.seq = event.seq
    output.enqueue(event)
  }
  function diagnostic(stage: string, message: string, level: 'info' | 'error' = 'info') {
    emit({ kind: 'diagnostic', code: 'dsh.input.' + stage, level, message, native: { messageUuid, turn, step } })
  }
  function complete(reason: Reason, flushed = false) {
    if (done) return
    done = true
    if (flushed) diagnostic('flushed', 'Native session flush confirmed.')
    emit({
      kind: 'turn.completed', reason, native: { messageUuid, accepted, consumed, flushed, turn, step },
      ...(snapshot.sessionUsage && { sessionUsage: snapshot.sessionUsage }),
    })
    emit({ kind: 'session.state', state: 'idle' })
    output.close()
    finished.resolve(reason)
  }
  function failed(message: string) {
    emit({ kind: 'request.failed', failure: { status: null, code: 'RUNTIME_REQUEST_FAILED', message, retryable: false } })
  }
  function receive(frame: Frame) {
    if (frame.id !== id || done || ('messageUuid' in frame && frame.messageUuid !== messageUuid)) return false
    if (frame.kind === 'duplicate' && !accepted) {
      diagnostic('duplicate', 'The native session already received this message.', 'error')
      complete('error')
    } else if (frame.kind === 'accepted' && !accepted) {
      accepted = true
      diagnostic('accepted', 'Native inbox accepted the input.')
    } else if (frame.kind === 'consumed' && accepted && !consumed) {
      consumed = true
      turn = frame.turn
      step = frame.step
      diagnostic('consumed', 'Native user message consumed.')
    } else if (frame.kind === 'completed' && accepted) {
      if ((frame.flushed && !consumed) || (!frame.flushed && !['cancelled', 'error'].includes(frame.reason))) return false
      if (frame.reason === 'error') failed(frame.tool ? 'Native text sessions cannot use tools.' : 'The native model request failed.')
      complete(frame.reason, frame.flushed)
    } else if (consumed && (frame.kind === 'delta' || frame.kind === 'thinking')) {
      emit({ kind: frame.kind === 'delta' ? 'assistant.delta' : 'assistant.thinking', text: frame.text })
    } else if (consumed && frame.kind === 'usage') {
      const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = frame
      snapshot.sessionUsage = {
        inputTokens: (snapshot.sessionUsage?.inputTokens ?? 0) + inputTokens + cacheReadTokens + cacheWriteTokens,
        outputTokens: (snapshot.sessionUsage?.outputTokens ?? 0) + outputTokens,
      }
      snapshot.usageUpdatedAt = Date.now()
      emit({ kind: 'usage', native: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } })
    } else return false
    return true
  }
  function lost(message: string) {
    if (done) return
    failed(message)
    complete('error')
  }
  emit({ kind: 'session.state', state: 'running' })
  return { id, reader, receive, lost, finished: finished.promise, get done() { return done }, cancelling: false }
}

async function connect(options: NativeOptions, input: RuntimeStartInput): Promise<RuntimeConnection> {
  const { installation, startupTimeoutMs = 15_000, runId } = input
  if (installation.driverId !== 'dsh-native' || installation.engineId !== 'echoflow-agent' ||
      installation.location.kind !== 'local' || !identity.safeParse(installation.installationId).success ||
      ![installation.executablePath, input.cwd, options.workerPath, options.home].every(isAbsolute)) {
    throw new RuntimeStartupError('Invalid native installation or workspace', '')
  }
  const [executable, cwd, worker] = await Promise.all([
    realpath(installation.executablePath), realpath(input.cwd), realpath(options.workerPath),
  ])
  const scope = digest([installation.installationId, installation.distribution, executable, worker])
  const child = spawn(executable, [worker], {
    cwd, env: environment(join(options.home, scope), executable), windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'json',
  })
  const listeners = new Set<(exit: RuntimeExit) => void>()
  const exited = Promise.withResolvers<void>()
  const ready = Promise.withResolvers<string>()
  let opening: PromiseWithResolvers<Opened> | undefined
  let active: ReturnType<typeof newTurn> | undefined
  let route: NativeRoute | undefined
  let lastRequest = 0
  let lastSequence = 0
  let settledId = 0
  let stopped = false
  let exit: RuntimeExit | undefined
  let killTimer: ReturnType<typeof setTimeout> | undefined
  let timeout = setTimeout(() => terminate('Native worker handshake timed out'), startupTimeoutMs)

  function release(failure: string | NativeHistoryMismatchError) {
    if (stopped) return
    stopped = true
    clearTimeout(timeout)
    const error = typeof failure === 'string' ? new RuntimeStartupError(failure, '') : failure
    ready.reject(error)
    opening?.reject(error)
    active?.lost(error.message)
    active = undefined
    if (route) {
      route.signal.removeEventListener('abort', revoked)
      route.close()
      route = undefined
    }
  }

  function terminate(failure: string | NativeHistoryMismatchError) {
    if (stopped) return
    release(failure)
    child.kill('SIGKILL')
  }

  function revoked() {
    terminate('Native model access was revoked')
  }

  function write(kind: string, data: Record<string, unknown> = {}) {
    const request = { v: 1, id: lastRequest + 1, kind, ...data }
    if (Buffer.byteLength(JSON.stringify(request)) > maxFrameBytes) throw new Error('Native request too large')
    lastRequest += 1
    try {
      child.send(request, error => { if (error) terminate('Native worker write failed') })
    } catch {
      terminate('Native worker disconnected')
    }
  }

  function close() {
    if (!stopped) {
      write('close')
      release('Native connection closed')
      killTimer = setTimeout(() => child.kill('SIGKILL'), 3_000)
    }
    return exited.promise
  }

  function receive(frame: Frame) {
    if (frame.kind === 'completed' && frame.id > 1 && frame.id <= settledId && frame.seq <= lastSequence) return true
    if (frame.seq !== ++lastSequence) return false
    if (frame.id > 1 && frame.id <= settledId) return true
    if (frame.kind === 'fatal') {
      if (frame.code === 'history' && opening && frame.id === lastRequest) terminate(new NativeHistoryMismatchError())
      else terminate(frame.code === 'node' ? 'Native worker requires Node.js >=24.9.0' : 'Native worker failed during ' + frame.code)
    } else if (frame.kind === 'ready' && frame.id === 0 && lastSequence === 1) {
      clearTimeout(timeout)
      ready.resolve(frame.version)
    } else if (frame.kind === 'opened' && opening && frame.id === lastRequest) {
      clearTimeout(timeout)
      opening.resolve(frame)
      opening = undefined
    } else if (!active?.receive(frame)) {
      return false
    }
    if (active?.done) {
      settledId = active.id
      active = undefined
    }
    return true
  }

  child.on('message', value => {
    if (stopped) return
    const result = workerFrame.safeParse(value)
    if (!result.success || Buffer.byteLength(JSON.stringify(value)) > maxFrameBytes || !receive(result.data)) {
      terminate('Invalid native worker frame')
    }
  })
  child.once('error', () => terminate('Native worker process failed'))
  child.once('disconnect', () => terminate('Native worker disconnected'))
  child.once('close', (code, signal) => {
    clearTimeout(killTimer)
    release('Native worker exited')
    exit = { code, signal }
    exited.resolve()
    for (const listener of listeners) listener(exit)
    listeners.clear()
  })

  async function cancel(turn = active): Promise<InterruptResult> {
    if (!turn || turn !== active || turn.done) return { status: 'not-running', forcedTerminate: false }
    if (!turn.cancelling) {
      turn.cancelling = true
      write('cancel', { target: turn.id })
    }
    const timer = setTimeout(() => terminate('Native cancellation timed out'), 5_000)
    const reason = await turn.finished
    clearTimeout(timer)
    if (stopped) return { status: 'cancelling', forcedTerminate: true }
    return { status: reason === 'cancelled' ? 'cancelled' : 'not-running', forcedTerminate: false }
  }

  function session(sessionId: string, opened: Opened, modelId: string, accountFingerprint: string): RuntimeSession {
    const stamp = createEventStamper({ sessionId, runId })
    const snapshot: RuntimeSnapshot = { runId, seq: 0, sessionUsage: opened.sessionUsage }
    function send(input: UserTurn): AsyncIterable<RuntimeEvent> {
      if (stopped) throw new Error('Native session closed')
      if (active) throw new RuntimeBusyError()
      if (input.attachments?.length) throw new UnsupportedRuntimeCapabilityError('prompt.image')
      if (input.references?.length) throw new UnsupportedRuntimeCapabilityError('prompt.embeddedResource')
      const { text, messageUuid = randomUUID() } = input
      if (!text.trim() || !identity.safeParse(messageUuid).success) throw new Error('Invalid native input')
      const turn = newTurn(lastRequest + 1, messageUuid, stamp, snapshot)
      active = turn
      try {
        write('send', { text, messageUuid })
      } catch (error) {
        active = undefined
        throw error
      }
      const iterator = {
        async next() {
          const result = await turn.reader.read()
          return result.done ? { done: true as const, value: undefined } : { done: false as const, value: result.value }
        },
        async return() {
          await cancel(turn)
          await turn.reader.cancel()
          return { done: true as const, value: undefined }
        },
      }
      return { [Symbol.asyncIterator]: () => iterator }
    }
    return {
      nativeSessionId: opened.nativeSessionId, modelId, accountFingerprint, snapshot, capabilities: capabilities(), send, close,
      nativeRecovery: opened.nativeRecovery,
      isNativeBridgeCurrent: route?.isBridgeCurrent,
      interrupt: () => cancel(),
      onEngineTurn: () => () => {},
      async respondApproval() { throw new UnsupportedRuntimeCapabilityError('approval.tool') },
      async updateQueue() { throw new UnsupportedRuntimeCapabilityError('prompt.queue') },
    }
  }

  let claimed = false
  async function open(
    request: NewSessionInput, nativeSessionId?: string, nativeCheckpoint?: ResumeSessionInput['nativeCheckpoint'],
  ): Promise<RuntimeSession> {
    if (stopped || claimed) throw new Error('Native connection unavailable')
    if (request.mcpServers?.length) {
      throw new UnsupportedRuntimeCapabilityError(request.mcpServers[0].kind === 'stdio' ? 'extensions.mcpStdio' : 'extensions.mcpHttp')
    }
    if (request.reasoningEffort) throw new UnsupportedRuntimeCapabilityError('config.reasoningEffort')
    if (request.permissionMode) throw new UnsupportedRuntimeCapabilityError('config.permissionMode')
    if (request.additionalDirectories?.length || request.systemPromptAppend) throw new UnsupportedRuntimeCapabilityError('prompt.context')
    if (!request.model || !identity.safeParse(request.model.model).success || !identity.safeParse(request.model.provider).success ||
        !identity.safeParse(request.sessionId).success || !isAbsolute(request.cwd)) throw new Error('Invalid native session')
    claimed = true
    const { provider, model } = request.model
    try {
      if (await realpath(request.cwd) !== cwd) {
        if (nativeSessionId) throw new NativeHistoryMismatchError('Native workspace mismatch')
        throw new Error('Native workspace mismatch')
      }
      if (stopped) throw new Error('Native connection closed')
      timeout = setTimeout(() => terminate('Native worker open timed out'), startupTimeoutMs)
      const pending = options.openRoute(provider, model).then(value => {
        if (stopped) {
          value.close()
          throw new Error('Native connection closed')
        }
        route = value
        return route
      })
      const authorization = await Promise.race([pending, exited.promise.then(() => { throw new Error('Native connection closed') })])
      const { fingerprint, baseURL, apiKey, signal } = authorization
      if (stopped || signal.aborted || !/^[a-f0-9]{64}$/.test(fingerprint) ||
          !identity.safeParse(apiKey).success || typeof baseURL !== 'string' || baseURL.length > 2048) {
        throw new Error('Invalid native model authorization')
      }
      signal.addEventListener('abort', revoked, { once: true })
      const binding = digest([scope, provider, fingerprint])
      opening = Promise.withResolvers<Opened>()
      write('open', { model, binding, baseURL, apiKey, nativeSessionId, nativeCheckpoint })
      const opened = await opening.promise
      if (stopped) throw new Error('Native connection closed')
      if ((nativeSessionId !== undefined && opened.nativeSessionId !== nativeSessionId) ||
          opened.nativeRecovery?.messageUuid !== nativeCheckpoint?.last?.messageUuid ||
          (opened.nativeRecovery && opened.nativeRecovery.outcome !== 'completed' && opened.nativeRecovery.missingText)) {
        throw new NativeHistoryMismatchError()
      }
      return session(request.sessionId, opened, model, fingerprint)
    } catch (error) {
      await close()
      throw error
    }
  }

  try {
    const agentVersion = await ready.promise
    return {
      capabilities: capabilities(), handshake: { agentVersion, protocolVersion: 1 },
      openSession: request => open(request),
      async resumeSession(request) {
        if (!identity.safeParse(request.nativeSessionId).success) throw new NativeHistoryMismatchError('Invalid native session ID')
        return open(request, request.nativeSessionId, request.nativeCheckpoint)
      },
      async *listSessions() { throw new UnsupportedRuntimeCapabilityError('session.list') },
      onExit(listener) {
        if (exit) listener(exit)
        else listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

export function createDshNativeDriver(options: NativeOptions): RuntimeDriver {
  return {
    engineId: 'echoflow-agent', driverId: 'dsh-native',
    start: input => connect(options, input),
    async probe(installation) {
      try {
        const connection = await connect(options, { installation, runId: randomUUID(), cwd: dirname(options.workerPath) })
        const { agentVersion, protocolVersion } = connection.handshake!
        await connection.close()
        return { ok: true, agentVersion, version: agentVersion, protocolVersion, error: null }
      } catch (error) {
        return {
          ok: false, version: null, agentVersion: null, protocolVersion: null,
          error: error instanceof RuntimeStartupError ? error.message : 'Native runtime unavailable',
        }
      }
    },
  }
}
