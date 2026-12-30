import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createQualityGateSandbox, sandboxTranscriptEvidence, type QualityGateSandbox } from '../sandbox'
import { waitForHttp as pollUntilReady } from '../wait-for-http'
import { withCleanup } from './cleanup'
import {
  AGENT_FLOW_SCENARIOS,
  buildMockToolPrompt,
  findOrderedTypes,
  firstOfType,
  type AgentFlowScenario,
  type ProtocolMessage,
} from './scenarios'

const MOCK_CLI = 'src/server/__tests__/fixtures/mock-sdk-cli.ts'
const FIXTURE = 'scripts/quality-gate/agent-flow/fixtures/workspace'
const DEFAULT_STEP_TIMEOUT_MS = 30_000

export type AgentFlowScenarioResult = {
  id: string
  title: string
  status: 'passed' | 'failed'
  durationMs: number
  error?: string
  covers: string[]
}

export function getPort() {
  return new Promise<number>((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(error => {
        server.off('error', reject)
        if (error) reject(error)
        else if (!port) reject(new Error('Agent server did not acquire a loopback port'))
        else resolvePort(port)
      })
    })
  })
}

export async function waitForHttp(url: string, timeoutMs: number, server?: Pick<Bun.ReadableSubprocess, 'exited'>) {
  if (!server) return pollUntilReady(url, timeoutMs, 200)

  // A port can be reused after exit. Cancel the probe itself so it cannot
  // continue polling a different process once this run has ended.
  const controller = new AbortController()
  const { signal } = controller
  const deadline = Date.now() + timeoutMs
  let lastError = ''
  const timedOut = () => new Error(`Timed out waiting for ${url}${lastError ? ` (${lastError})` : ''}`)
  const exited = server.exited.then(code => {
    throw new Error(`Agent server exited before readiness (code ${code})`)
  })
  const timeout = delay(timeoutMs, undefined, { signal }).then(() => { throw timedOut() })
  async function probe() {
    while (!signal.aborted && Date.now() < deadline) {
      try {
        const response = await fetch(url, { signal })
        await response.body?.cancel()
        if (response.ok && Date.now() < deadline) return
        lastError = `HTTP ${response.status}`
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0 || signal.aborted) break
      await delay(Math.min(200, remaining), undefined, { signal })
    }
    throw timedOut()
  }
  try {
    await Promise.race([exited, timeout, probe()])
  } finally {
    controller.abort()
  }
}

export async function pipeToFile(stream: ReadableStream<Uint8Array> | null, path: string) {
  if (!stream) return
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      appendFileSync(path, decoder.decode(value, { stream: true }))
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
}

async function stopAgentServer(server: Bun.ReadableSubprocess) {
  if (server.exitCode !== null || server.signalCode !== null) {
    throw new Error(`Agent server exited before shutdown (code ${await server.exited})`)
  }
  const timer = setTimeout(() => server.kill('SIGKILL'), 15_000)
  try {
    let code: number
    try {
      server.kill('SIGTERM')
    } finally {
      code = await server.exited
    }
    if (code !== 0 && server.signalCode !== 'SIGTERM') {
      throw new Error(`Agent server shutdown failed (code ${code})`)
    }
  } finally {
    clearTimeout(timer)
  }
}

export async function withAgentFlowServer(
  options: {
    rootDir: string
    artifactDir: string
    label: string
    seedProviders: boolean
    envOverrides?: Record<string, string>
    results: readonly { id: string; status: string; error?: string; detail?: string }[]
  },
  run: (context: { baseUrl: string; workRoot: string; configDir: string }) => Promise<void>,
  report: (sandbox: QualityGateSandbox) => void,
) {
  const { rootDir, artifactDir, label, seedProviders, envOverrides } = options
  const serverLogPath = join(artifactDir, 'server.log')
  const port = await getPort()
  const baseUrl = `http://127.0.0.1:${port}`
  const workRoot = await mkdtemp(join(tmpdir(), `agentmates-${label}-`))
  let sandbox: QualityGateSandbox | undefined
  let server: Bun.ReadableSubprocess | undefined
  let pumps: Promise<PromiseSettledResult<void>[]> | undefined
  await withCleanup(
    async () => {
      cpSync(join(rootDir, FIXTURE), workRoot, { recursive: true })
      sandbox = createQualityGateSandbox({ label, seedProviders, envOverrides })
      server = Bun.spawn(['bun', 'run', 'src/server/index.ts', '--host', '127.0.0.1', '--port', String(port)], {
        cwd: rootDir,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...sandbox.env, SERVER_PORT: String(port) },
      })
      pumps = Promise.allSettled([pipeToFile(server.stdout, serverLogPath), pipeToFile(server.stderr, serverLogPath)])
      await waitForHttp(`${baseUrl}/health`, 60_000, server)
      await run({ baseUrl, workRoot, configDir: sandbox.configDir })
    },
    () => server && stopAgentServer(server),
    async () => {
      if (!pumps) return
      for (const pump of await pumps) {
        if (pump.status === 'rejected') throw pump.reason
      }
    },
    () => { if (sandbox) report(sandbox) },
    () => sandbox?.cleanup(),
    () => rmSync(workRoot, { recursive: true, force: true }),
  ).catch(error => {
    // Both lanes collect failed scenarios and continue. If shutdown then
    // throws, the caller never receives that collection to print it.
    const first = options.results.find(result => result.status === 'failed')
    if (!first) throw error
    const shutdown = error instanceof Error ? error.message : String(error)
    throw new Error(`${first.id}: ${first.error ?? first.detail}\n${shutdown}`, { cause: error })
  })
}

/**
 * Exported for `live.ts`, which drives the same protocol against a real provider.
 * The transport, the ordering assertions and the turn loop are identical there —
 * only the runtime behind the CLI and the assertions' tolerance differ — so the two
 * runners share this rather than growing a second, drifting copy.
 *
 * Thin client over the real session WebSocket. It records every frame so a scenario
 * can assert on ordering after the fact instead of racing the stream.
 */
export class SessionSocket {
  readonly messages: ProtocolMessage[] = []
  private ws: WebSocket | null = null
  private connection = new AbortController()

  /** `query`: extra URL parameters, e.g. a resumable stream (`stream=…&ack=…&epoch=…`). */
  constructor(private readonly baseUrl: string, private readonly sessionId: string, private readonly query = '') {}

  async open() {
    if (this.ws) this.close()
    this.connection = new AbortController()
    const { signal } = this.connection
    const start = this.messages.length
    const wsUrl = `${this.baseUrl.replace(/^http/, 'ws')}/ws/${this.sessionId}${this.query ? `?${this.query}` : ''}`
    const ws = new WebSocket(wsUrl)
    this.ws = ws
    const opened = Promise.withResolvers<void>()
    const timer = setTimeout(() => opened.reject(new Error('WebSocket open timed out')), DEFAULT_STEP_TIMEOUT_MS)
    const onDisconnect = () => opened.reject(signal.reason)
    signal.addEventListener('abort', onDisconnect, { once: true })
    ws.onopen = () => opened.resolve()
    ws.onerror = () => {
      if (this.ws === ws) this.disconnect(new Error(ws.onopen ? 'WebSocket failed to open' : 'WebSocket error'))
    }
    ws.onclose = () => {
      if (this.ws === ws) this.disconnect(new Error('WebSocket closed'), true)
    }
    ws.onmessage = (event) => {
      if (this.ws !== ws) return
      try {
        this.messages.push(JSON.parse(String(event.data)) as ProtocolMessage)
      } catch {
        this.disconnect(new Error('Invalid WebSocket message'))
      }
    }
    try {
      await opened.promise.finally(() => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onDisconnect)
        ws.onopen = null
      })
      signal.throwIfAborted()
      // A resumed stream continues the old connection, so the session sends no new `connected`.
      await this.waitFor(
        message => message.type === 'connected' || (message.type === 'stream_attached' && message.resumed === true),
        DEFAULT_STEP_TIMEOUT_MS, 'session connection', start,
      )
      signal.throwIfAborted()
      return this
    } catch (error) {
      if (this.ws === ws) this.close()
      throw error
    }
  }

  send(message: Record<string, unknown>) {
    this.sendRaw(JSON.stringify(message))
  }

  sendRaw(text: string) {
    if (!this.ws) throw new Error('socket is not open')
    this.ws.send(text)
  }

  throwIfDisconnected() {
    this.connection.signal.throwIfAborted()
  }

  /** A disconnected observer cannot prove that a stream went quiet. */
  async waitWhileConnected(ms: number) {
    const { signal } = this.connection
    try {
      await delay(ms, undefined, { signal })
    } catch (error) {
      signal.throwIfAborted()
      throw error
    }
  }

  /**
   * @param fromIndex Scan position. Turn-scoped waits must pass the buffer length
   *   captured before the prompt was sent, otherwise the previous turn's
   *   `message_complete` satisfies the wait immediately.
   */
  async waitFor(
    predicate: (message: ProtocolMessage) => boolean,
    timeoutMs = DEFAULT_STEP_TIMEOUT_MS,
    label = 'message',
    fromIndex = 0,
  ): Promise<ProtocolMessage> {
    const deadline = Date.now() + timeoutMs
    let cursor = fromIndex
    while (Date.now() < deadline) {
      this.throwIfDisconnected()
      while (cursor < this.messages.length) {
        const message = this.messages[cursor]!
        cursor += 1
        if (predicate(message)) return message
      }
      await this.waitWhileConnected(Math.min(25, deadline - Date.now()))
    }
    throw new Error(`Timed out waiting for ${label}. Seen: ${this.messages.map((m) => m.type).join(', ')}`)
  }

  private disconnect(reason: Error, alreadyClosed = false) {
    const ws = this.ws
    this.ws = null
    this.connection.abort(reason)
    if (!ws) return
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null
    if (!alreadyClosed) ws.close()
  }

  close() {
    this.disconnect(new Error('WebSocket closed'))
  }
}

type ScenarioContext = {
  baseUrl: string
  workRoot: string
  sandboxConfigDir: string
  artifactDir: string
  createSession(): Promise<string>
  openSocket(sessionId: string): Promise<SessionSocket>
}

export function assertOrder(messages: readonly ProtocolMessage[], types: readonly string[]) {
  const ordered = findOrderedTypes(messages, types)
  if (ordered.ok === false) {
    throw new Error(`expected ${types.join(' -> ')} but ${ordered.missing} never arrived; saw ${ordered.seen.join(', ')}`)
  }
}

/** Drives one prompt to completion and returns the frames observed for that turn. */
export async function runTurn(socket: SessionSocket, prompt: string, timeoutMs = DEFAULT_STEP_TIMEOUT_MS) {
  const start = socket.messages.length
  socket.send({ type: 'user_message', content: prompt })
  await socket.waitFor((message) => message.type === 'message_complete', timeoutMs, 'message_complete', start)
  return socket.messages.slice(start)
}

const runners: Record<string, (ctx: ScenarioContext) => Promise<void>> = {
  async 'session-and-first-turn'(ctx) {
    const sessionId = await ctx.createSession()
    const socket = await ctx.openSocket(sessionId)
    try {
      // Pin a runtime the way the desktop first-turn selector does. The mock CLI has
      // no provider, so this proves the control frame is accepted and does not abort
      // the turn.
      socket.send({ type: 'set_runtime_config', providerId: null, modelId: 'current' })
      const turn = await runTurn(socket, 'hello from agent flow')
      assertOrder(turn, ['content_start', 'content_delta', 'message_complete'])
      const delta = turn.find((message) => message.type === 'content_delta' && typeof message.text === 'string')
      if (!delta || !String(delta.text).includes('hello from agent flow')) {
        throw new Error(`first turn did not stream the prompt back; got ${JSON.stringify(delta)}`)
      }
    } finally {
      socket.close()
    }
  },

  async 'tool-permission-allow'(ctx) {
    const sessionId = await ctx.createSession()
    const socket = await ctx.openSocket(sessionId)
    const target = join(ctx.workRoot, 'allowed.txt')
    try {
      const prompt = buildMockToolPrompt({
        tool: 'Write',
        input: { file_path: target, content: 'allowed' },
        write: { path: target, content: 'allowed-by-permission' },
        reply: 'wrote allowed.txt',
      })
      const start = socket.messages.length
      socket.send({ type: 'user_message', content: prompt })

      const request = await socket.waitFor((message) => message.type === 'permission_request', DEFAULT_STEP_TIMEOUT_MS, 'permission_request', start)
      if (request.toolName !== 'Write') {
        throw new Error(`permission request carried the wrong tool: ${JSON.stringify(request)}`)
      }
      if (existsSync(target)) {
        throw new Error('tool wrote the file before the permission request was answered')
      }

      socket.send({ type: 'permission_response', requestId: request.requestId, allowed: true, rule: 'agent-flow' })
      await socket.waitFor((message) => message.type === 'message_complete', DEFAULT_STEP_TIMEOUT_MS, 'message_complete', start)
      const turn = socket.messages.slice(start)

      assertOrder(turn, ['content_start', 'permission_request', 'tool_result', 'message_complete'])
      const result = firstOfType(turn, 'tool_result')
      if (result?.isError !== false) {
        throw new Error(`approved tool reported an error: ${JSON.stringify(result)}`)
      }
      if (!existsSync(target) || readFileSync(target, 'utf8') !== 'allowed-by-permission') {
        throw new Error('approved tool did not write the fixture file')
      }
    } finally {
      socket.close()
    }
  },

  async 'tool-permission-deny'(ctx) {
    const sessionId = await ctx.createSession()
    const socket = await ctx.openSocket(sessionId)
    const target = join(ctx.workRoot, 'denied.txt')
    try {
      const prompt = buildMockToolPrompt({
        tool: 'Write',
        input: { file_path: target, content: 'denied' },
        write: { path: target, content: 'should-never-exist' },
      })
      const start = socket.messages.length
      socket.send({ type: 'user_message', content: prompt })

      const request = await socket.waitFor((message) => message.type === 'permission_request', DEFAULT_STEP_TIMEOUT_MS, 'permission_request', start)
      socket.send({ type: 'permission_response', requestId: request.requestId, allowed: false })
      await socket.waitFor((message) => message.type === 'message_complete', DEFAULT_STEP_TIMEOUT_MS, 'message_complete', start)
      const turn = socket.messages.slice(start)

      const result = firstOfType(turn, 'tool_result')
      if (!result || result.isError !== true) {
        throw new Error(`denied tool did not produce an error tool_result: ${JSON.stringify(result)}`)
      }
      if (existsSync(target)) {
        throw new Error('denied tool still wrote the fixture file')
      }
    } finally {
      socket.close()
    }
  },

  async 'tool-failure'(ctx) {
    const sessionId = await ctx.createSession()
    const socket = await ctx.openSocket(sessionId)
    try {
      const prompt = buildMockToolPrompt({
        tool: 'Bash',
        input: { command: 'exit 1' },
        failWith: 'command exited with code 1',
      })
      const start = socket.messages.length
      socket.send({ type: 'user_message', content: prompt })
      const request = await socket.waitFor((message) => message.type === 'permission_request', DEFAULT_STEP_TIMEOUT_MS, 'permission_request', start)
      socket.send({ type: 'permission_response', requestId: request.requestId, allowed: true, rule: 'agent-flow' })
      await socket.waitFor((message) => message.type === 'message_complete', DEFAULT_STEP_TIMEOUT_MS, 'message_complete', start)

      const result = firstOfType(socket.messages.slice(start), 'tool_result')
      if (!result || result.isError !== true || !String(result.content).includes('exit')) {
        throw new Error(`failing tool was not surfaced as an error: ${JSON.stringify(result)}`)
      }
    } finally {
      socket.close()
    }
  },

  async 'api-error'(ctx) {
    const sessionId = await ctx.createSession()
    const socket = await ctx.openSocket(sessionId)
    try {
      const start = socket.messages.length
      socket.send({ type: 'user_message', content: 'please trigger api error now' })
      await socket.waitFor((message) => message.type === 'message_complete', DEFAULT_STEP_TIMEOUT_MS, 'message_complete', start)
      const turn = socket.messages.slice(start)
      const surfaced = turn.some((message) => JSON.stringify(message).includes('Prompt is too long'))
      if (!surfaced) {
        throw new Error(`provider API error never reached the client; saw ${turn.map((m) => m.type).join(', ')}`)
      }

      // The session must survive an API error: the next turn still streams.
      const recovery = await runTurn(socket, 'still alive')
      assertOrder(recovery, ['content_delta', 'message_complete'])
    } finally {
      socket.close()
    }
  },

  async interrupt(ctx) {
    const sessionId = await ctx.createSession()
    const socket = await ctx.openSocket(sessionId)
    const target = join(ctx.workRoot, 'interrupted.txt')
    try {
      // Park the turn on an unanswered permission request, then stop generation.
      const prompt = buildMockToolPrompt({
        tool: 'Write',
        input: { file_path: target, content: 'x' },
        write: { path: target, content: 'x' },
      })
      const start = socket.messages.length
      socket.send({ type: 'user_message', content: prompt })
      const pending = await socket.waitFor(
        (message) => message.type === 'permission_request' && message.toolName === 'Write',
        DEFAULT_STEP_TIMEOUT_MS,
        'Write permission_request',
        start,
      )
      if (typeof pending.requestId !== 'string' || !pending.requestId ||
          typeof pending.toolUseId !== 'string' || !pending.toolUseId) {
        throw new Error('The mock Write request is missing its requestId or toolUseId')
      }

      const stopped = socket.messages.length
      socket.send({ type: 'stop_generation' })
      socket.send({ type: 'sync_state' })
      const state = await socket.waitFor(
        (message) => message.type === 'session_state',
        DEFAULT_STEP_TIMEOUT_MS,
        'session_state after stop_generation',
        stopped,
      )
      if (state.turnState !== 'idle' && state.turnState !== 'running') {
        throw new Error(`sync_state returned an unknown turn state: ${JSON.stringify(state)}`)
      }
      const resolution = await socket.waitFor(
        (message) => message.type === 'permission_resolved' && message.requestId === pending.requestId,
        DEFAULT_STEP_TIMEOUT_MS,
        'cancellation of the interrupted tool',
        stopped,
      )
      // The mock SDK sends control_cancel_request without an allow/deny decision.
      if (resolution.permissionType !== 'tool' || resolution.allowed !== undefined) {
        throw new Error(`Expected a tool cancellation, got ${JSON.stringify(resolution)}`)
      }
      const afterCancel = socket.messages.length
      socket.send({ type: 'sync_state' })
      const snapshot = await socket.waitFor(
        (message) => message.type === 'permission_requests_snapshot',
        DEFAULT_STEP_TIMEOUT_MS,
        'pending permissions after cancellation',
        afterCancel,
      )
      if (!Array.isArray(snapshot.toolRequestIds) || snapshot.toolRequestIds.includes(pending.requestId)) {
        throw new Error('The interrupted tool is still awaiting approval')
      }
      const finalState = await socket.waitFor(
        (message) => message.type === 'session_state',
        DEFAULT_STEP_TIMEOUT_MS,
        'session_state after cancellation',
        afterCancel,
      )
      if (finalState.turnState !== 'idle' || snapshot.turnActive !== false) {
        throw new Error(`Expected idle after cancellation, got ${finalState.turnState} with turnActive=${snapshot.turnActive}`)
      }

      const turn = socket.messages.slice(start)
      const resolutions = turn.filter(message => message.type === 'permission_resolved' && message.requestId === pending.requestId)
      if (resolutions.length !== 1) {
        throw new Error(`The interrupted tool must resolve exactly once, saw ${resolutions.length} resolutions`)
      }
      if (turn.some(message => message.type === 'tool_result' && message.toolUseId === pending.toolUseId)) {
        throw new Error('The interrupted tool produced a tool_result')
      }
      // Stop can suppress the SDK's tool_result, so also check the mock's actual side effect.
      if (await Bun.file(target).exists()) {
        throw new Error('The interrupted tool wrote the fixture file')
      }
    } finally {
      socket.close()
    }
  },

  async 'reconnect-permission-replay'(ctx) {
    const sessionId = await ctx.createSession()
    const first = await ctx.openSocket(sessionId)
    const target = join(ctx.workRoot, 'reconnected.txt')
    try {
      const prompt = buildMockToolPrompt({
        tool: 'Write',
        input: { file_path: target, content: 'reconnect' },
        write: { path: target, content: 'written-after-reconnect' },
      })
      first.send({ type: 'user_message', content: prompt })
      const original = await first.waitFor((message) => message.type === 'permission_request', DEFAULT_STEP_TIMEOUT_MS, 'permission_request')
      first.close()

      // Reconnecting must replay the still-pending request; otherwise a dropped
      // desktop connection strands the turn behind an approval nobody can see.
      const second = await ctx.openSocket(sessionId)
      try {
        const replayed = await second.waitFor(
          (message) => message.type === 'permission_request' && message.requestId === original.requestId,
          DEFAULT_STEP_TIMEOUT_MS,
          'replayed permission_request',
        )
        second.send({ type: 'permission_response', requestId: replayed.requestId, allowed: true, rule: 'agent-flow' })
        await second.waitFor((message) => message.type === 'message_complete', DEFAULT_STEP_TIMEOUT_MS, 'message_complete')
        if (!existsSync(target)) {
          throw new Error('approving the replayed request did not complete the tool')
        }
      } finally {
        second.close()
      }
    } finally {
      first.close()
    }
  },

  async 'stream-resume-mid-turn'(ctx) {
    const sessionId = await ctx.createSession()
    const stream = 'agentFlowResumeStream0'
    const target = join(ctx.workRoot, 'resumed.txt')
    const first = await new SessionSocket(ctx.baseUrl, sessionId, `stream=${stream}`).open()
    let second: SessionSocket | undefined
    try {
      const attached = first.messages[0]
      if (attached?.type !== 'stream_attached' || attached.resumed !== false) {
        throw new Error(`a new stream must announce itself first; saw ${JSON.stringify(attached)}`)
      }
      first.sendRaw(JSON.stringify({ cseq: 1, type: 'user_message', content: buildMockToolPrompt({
        tool: 'Write',
        input: { file_path: target, content: 'resume' },
        write: { path: target, content: 'written-after-resume' },
      }) }))
      const pending = await first.waitFor((message) => message.type === 'permission_request', DEFAULT_STEP_TIMEOUT_MS, 'permission_request')
      const lastSeq = Math.max(...first.messages.map((message) => typeof message.seq === 'number' ? message.seq : 0))
      first.close()
      await Bun.sleep(100)

      // The phone comes back on a new socket: the server continues the same session
      // connection and replays only what this client has not acknowledged.
      second = await new SessionSocket(ctx.baseUrl, sessionId, `stream=${stream}&ack=${lastSeq}&epoch=${String(attached.epoch)}`).open()
      if (second.messages.some((message) => message.type === 'connected' || message.type === 'permission_requests_snapshot')) {
        throw new Error('a resumed stream must not reopen the session')
      }
      const approval = JSON.stringify({ cseq: 2, type: 'permission_response', requestId: pending.requestId, allowed: true, rule: 'agent-flow' })
      second.sendRaw(approval)
      // A resend after an uncertain drop must not reach the session twice.
      second.sendRaw(approval)
      await second.waitFor((message) => message.type === 'message_complete', DEFAULT_STEP_TIMEOUT_MS, 'message_complete')
      if (!existsSync(target)) throw new Error('approving over the resumed stream did not complete the tool')
      const acks = second.messages.filter((message) => message.type === 'command_ack' && message.cseq === 2)
      if (acks.length !== 2) throw new Error(`each copy of a command must be acknowledged; saw ${acks.length}`)
      // Each approval the session handles is answered to the CLI and announced with
      // `permission_resolved`, so a second announcement means the resend got through.
      const resolved = second.messages.filter((message) => message.type === 'permission_resolved' && message.requestId === pending.requestId)
      if (resolved.length !== 1) throw new Error(`the approval must reach the session exactly once; saw ${resolved.length} permission_resolved`)
    } finally {
      second?.close()
      first.close()
    }
  },

  async 'session-recovery'(ctx) {
    const sessionId = await ctx.createSession()
    const socket = await ctx.openSocket(sessionId)
    try {
      await runTurn(socket, 'remember this line')
    } finally {
      socket.close()
    }
    // Let the close settle so the reopen is a genuine reconnect, not a second
    // concurrent client on a still-open session.
    await Bun.sleep(300)

    const evidence = sandboxTranscriptEvidence(ctx.sandboxConfigDir)
    if (evidence.transcriptFiles === 0) {
      throw new Error(`no transcript was written under the sandbox config dir ${ctx.sandboxConfigDir}`)
    }

    const listed = await fetch(`${ctx.baseUrl}/api/sessions`)
    if (!listed.ok) throw new Error(`GET /api/sessions returned HTTP ${listed.status}`)
    if (!(await listed.text()).includes(sessionId)) {
      throw new Error('session disappeared from the session list after the client disconnected')
    }

    const messages = await fetch(`${ctx.baseUrl}/api/sessions/${sessionId}/messages`)
    if (!messages.ok) throw new Error(`GET /api/sessions/:id/messages returned HTTP ${messages.status}`)

    // Reopening the same session id must produce a live connection again. Transcript
    // *content* replay is deliberately not asserted here: the turn records are
    // written by the real Claude CLI, and the mock runtime does not author them.
    // Content-level recovery is covered by the live provider lane.
    const reopened = await ctx.openSocket(sessionId)
    try {
      reopened.send({ type: 'sync_state' })
      await reopened.waitFor((message) => message.type === 'session_state', DEFAULT_STEP_TIMEOUT_MS, 'session_state after reconnect')
      const followUp = await runTurn(reopened, 'still here after reconnect')
      assertOrder(followUp, ['content_delta', 'message_complete'])
    } finally {
      reopened.close()
    }
  },
}

export async function executeAgentFlow(options: {
  rootDir: string
  artifactDir: string
  scenarios: AgentFlowScenario[]
}): Promise<AgentFlowScenarioResult[]> {
  const { rootDir, artifactDir, scenarios } = options
  mkdirSync(artifactDir, { recursive: true })
  const results: AgentFlowScenarioResult[] = []

  // No provider, no credentials, no network: the runtime is the repository's own
  // mock SDK CLI, and all user state lives in a throwaway config dir.
  await withAgentFlowServer({
    rootDir,
    artifactDir,
    results,
    label: 'agent-flow',
    seedProviders: false,
    envOverrides: {
      CLAUDE_CLI_PATH: resolve(rootDir, MOCK_CLI),
      ECHOFLOW_DISABLE_TERMINAL_SHELL_ENV: '1',
    },
  }, async ({ baseUrl, workRoot, configDir }) => {
    const ctx: ScenarioContext = {
      baseUrl,
      workRoot,
      sandboxConfigDir: configDir,
      artifactDir,
      async createSession() {
        const response = await fetch(`${baseUrl}/api/sessions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ workDir: workRoot }),
        })
        if (!response.ok) {
          throw new Error(`POST /api/sessions failed with HTTP ${response.status}: ${await response.text()}`)
        }
        const session = await response.json() as { sessionId?: string }
        if (!session.sessionId) throw new Error('session response did not include sessionId')
        return session.sessionId
      },
      async openSocket(sessionId) {
        return new SessionSocket(baseUrl, sessionId).open()
      },
    }

    for (const scenario of scenarios) {
      const started = Date.now()
      const runner = runners[scenario.id]
      if (!runner) {
        results.push({
          id: scenario.id,
          title: scenario.title,
          status: 'failed',
          durationMs: 0,
          error: `no runner implemented for scenario "${scenario.id}"`,
          covers: scenario.covers,
        })
        continue
      }

      try {
        await runner(ctx)
        results.push({ id: scenario.id, title: scenario.title, status: 'passed', durationMs: Date.now() - started, covers: scenario.covers })
      } catch (error) {
        results.push({
          id: scenario.id,
          title: scenario.title,
          status: 'failed',
          durationMs: Date.now() - started,
          error: error instanceof Error ? error.message : String(error),
          covers: scenario.covers,
        })
      }
    }
  }, sandbox => {
    const mutations = sandbox.detectUserStateMutations()
    writeFileSync(join(artifactDir, 'agent-flow-results.json'), JSON.stringify({
      sandboxConfigDir: sandbox.configDir,
      realConfigMutations: mutations,
      sandboxTranscripts: sandboxTranscriptEvidence(sandbox.configDir),
      results,
    }, null, 2) + '\n')
    if (mutations.length > 0) {
      results.push({
        id: 'user-state-guard',
        title: 'Agent flow left the developer config untouched',
        status: 'failed',
        durationMs: 0,
        error: `wrote to the developer's real config: ${mutations.join(', ')}`,
        covers: [],
      })
    }
  })

  return results
}

export { AGENT_FLOW_SCENARIOS, runners as AGENT_FLOW_RUNNERS }
