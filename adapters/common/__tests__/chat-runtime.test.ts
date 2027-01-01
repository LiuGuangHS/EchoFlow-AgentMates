/**
 * Shared IM chat runtime — round-trip tests.
 *
 * The runtime is the piece every new platform depends on, so these tests drive
 * the real transitions (an inbound message, a server stream, a permission
 * reply) through fake *transports* rather than asserting hand-written state.
 * Only the WebSocket bridge and the HTTP client are faked: those are the
 * process boundaries, and everything between them is the code under test.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { ECHOFLOW_PRODUCT_NAME } from '../brand.js'
import { currentReplyAnchor, ImChatRuntime, NoticeNotDeliveredError, type ChatPort, type ResponseStream } from '../chat-runtime.js'
import { loadConfig } from '../config.js'
import { MessageDedup } from '../message-dedup.js'
import { SessionStore } from '../session-store.js'
import { AdapterHttpClient, type SessionListItem } from '../http-client.js'
import { LEGACY_STOP, type AttachmentRef, type ClearResult, type ServerMessage, type WsBridge } from '../ws-bridge.js'

const CHAT_ID = 'chat-1'
const USER_ID = 'user-1'

let tmpDir: string
let originalConfigDir: string | undefined
const dedupStores: MessageDedup[] = []

type SentMessage = { content: string; attachments?: unknown[] }

class FakeBridge {
  sessions = new Map<string, string>()
  private connections = new Map<string, AbortController>()

  getSessionSignal(chatId: string) {
    return this.connections.get(chatId)?.signal
  }

  handlers = new Map<string, (msg: ServerMessage) => void | Promise<void>>()
  sent: SentMessage[] = []
  sentLeaseIds: Array<string | undefined> = []
  permissionResponses: Array<{ requestId: string; allowed: boolean; rule?: string }> = []
  syncRequests: string[] = []
  requestSyncState(chatId: string): boolean {
    this.syncRequests.push(chatId)
    return true
  }

  stopped: string[] = []
  stopTurnId: string | typeof LEGACY_STOP = 'A'
  getStopTurnId(chatId: string) { return this.sessions.has(chatId) ? this.stopTurnId : undefined }
  resets: string[] = []
  sendResult = true

  connectSession(chatId: string, sessionId: string): boolean {
    this.connections.get(chatId)?.abort()
    this.connections.set(chatId, new AbortController())
    this.sessions.set(chatId, sessionId)
    return true
  }

  onServerMessage(chatId: string, handler: (msg: ServerMessage) => void | Promise<void>): void {
    this.handlers.set(chatId, handler)
  }

  getSessionId(chatId: string): string | null {
    return this.sessions.get(chatId) ?? null
  }

  hasSession(chatId: string): boolean {
    return this.sessions.has(chatId)
  }

  isSessionOpen(chatId: string, sessionId?: string): boolean {
    const current = this.sessions.get(chatId)
    if (!current) return false
    return sessionId ? current === sessionId : true
  }

  resetSession(chatId: string): void {
    this.resets.push(chatId)
    this.connections.get(chatId)?.abort()
    this.connections.delete(chatId)
    this.sessions.delete(chatId)
    this.handlers.delete(chatId)
  }

  waitForOpen(): Promise<boolean> {
    return Promise.resolve(true)
  }

  sendUserMessage(_chatId: string, content: string, attachments?: unknown[], powerActivityLeaseId?: string): boolean {
    if (!this.sendResult) return false
    this.sent.push({ content, attachments })
    this.sentLeaseIds.push(powerActivityLeaseId)
    return true
  }

  async sendClear(chatId: string, options?: { powerActivityLeaseId?: string }): Promise<ClearResult> {
    return this.sendUserMessage(chatId, '/clear', undefined, options?.powerActivityLeaseId) ? 'cleared' : 'not_sent'
  }

  sendPermissionResponse(_chatId: string, requestId: string, allowed: boolean, rule?: string): boolean {
    this.permissionResponses.push({ requestId, allowed, rule })
    return true
  }

  sendStopGeneration(chatId: string): boolean {
    this.stopped.push(chatId)
    return true
  }
}

class FakeHttpClient {
  acquiredLeases: string[] = []
  releasedLeases: string[] = []
  leaseSupported = true
  acquireLeaseHook: (() => Promise<void>) | undefined
  sessions: SessionListItem[] = []
  createdSessions: string[] = []
  existingSessions = new Set<string>()
  projects: Array<{ projectName: string; realPath: string; branch?: string }> = []
  nextSessionId = 'session-1'

  async acquirePowerActivityLease(leaseId: string): Promise<boolean> {
    this.acquiredLeases.push(leaseId)
    await this.acquireLeaseHook?.()
    return this.leaseSupported
  }

  async releasePowerActivityLease(leaseId: string): Promise<void> {
    this.releasedLeases.push(leaseId)
  }

  async createSession(workDir: string): Promise<string> {
    this.createdSessions.push(workDir)
    const id = `${this.nextSessionId}-${this.createdSessions.length}`
    this.existingSessions.add(id)
    return id
  }

  async sessionExists(sessionId: string): Promise<boolean> {
    return this.existingSessions.has(sessionId)
  }

  resolveAllowedProjectPath(value?: string | null) {
    return value ?? null
  }

  async listRecentProjects() {
    return this.projects
  }

  async listSessions() {
    return { sessions: this.sessions, total: this.sessions.length }
  }

  async matchProject(query: string) {
    const project = this.projects.find((item) => item.projectName === query)
    return project ? { project } : {}
  }

  async getGitInfo() {
    return { repoName: 'demo', workDir: '/tmp/demo', branch: 'main' }
  }

  async getTasksForSession() {
    return []
  }
}

class RecordingResponse implements ResponseStream {
  appended: string[] = []
  finished = 0

  async append(delta: string): Promise<void> {
    this.appended.push(delta)
  }

  async finish(): Promise<void> {
    this.finished += 1
  }
}

function createPort() {
  const notices: string[] = []
  const responses: RecordingResponse[] = []
  const busy: boolean[] = []
  const images: Array<{ mime: string; alt?: string }> = []
  const port: ChatPort = {
    platform: 'wecom',
    logPrefix: '[Test]',
    async sendNotice(_chatId, text) {
      notices.push(text)
    },
    createResponse() {
      const response = new RecordingResponse()
      responses.push(response)
      return response
    },
    async sendImage(_chatId, image) {
      images.push({ mime: image.mime, alt: image.alt })
    },
    setBusy(_chatId, value) {
      busy.push(value)
    },
  }
  return { port, notices, responses, busy, images }
}

function writeAdapterConfig(config: Record<string, unknown>): void {
  fs.writeFileSync(path.join(tmpDir, 'adapters.json'), JSON.stringify(config, null, 2))
}

function reselect(store: SessionStore) {
  const current = store.get(CHAT_ID)!
  const clock = spyOn(Date, 'now').mockReturnValue(current.updatedAt + 1)
  try {
    store.set(CHAT_ID, current.sessionId, current.workDir)
  } finally {
    clock.mockRestore()
  }
}

function createRuntime(overrides: { workDir?: string; deferredFlush?: boolean; accountId?: string; client?: AdapterHttpClient } = {}) {
  const { port, notices, responses, busy, images } = createPort()
  const bridge = new FakeBridge()
  const httpClient = new FakeHttpClient()
  const sessionStore = new SessionStore(path.join(tmpDir, 'adapter-sessions.json'),
    overrides.accountId ? { platform: port.platform, accountId: overrides.accountId } : undefined)
  const dedup = new MessageDedup()
  dedupStores.push(dedup)
  const config = loadConfig()
  const runtime = new ImChatRuntime({
    port,
    config,
    platformConfig: config.wecom,
    bridge: bridge as unknown as WsBridge,
    sessionStore,
    httpClient: overrides.client ?? httpClient as unknown as AdapterHttpClient,
    defaultWorkDir: overrides.workDir ?? tmpDir,
    dedup,
    // Flush immediately so a test does not have to wait on a timer.
    flushIntervalMs: overrides.deferredFlush ? 60_000 : 1,
    flushCharThreshold: overrides.deferredFlush ? 1_000 : 1,
  })
  return { runtime, port, notices, responses, busy, images, bridge, httpClient, sessionStore, dedup }
}

async function inbound(
  runtime: ImChatRuntime,
  text: string,
  overrides: Partial<{
    dedupKey: string
    userId: string
    loadAttachments: () => Promise<AttachmentRef[]>
    hasAttachments: boolean
  }> = {},
): Promise<void> {
  await runtime.handleInbound({
    chatId: CHAT_ID,
    userId: overrides.userId ?? USER_ID,
    displayName: 'Tester',
    dedupKey: overrides.dedupKey ?? `msg-${Math.random()}`,
    text,
    loadAttachments: overrides.loadAttachments,
    hasAttachments: overrides.hasAttachments,
  })
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-runtime-test-'))
  originalConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = tmpDir
  writeAdapterConfig({ wecom: { pairedUsers: [{ userId: USER_ID, displayName: 'Tester', pairedAt: 1 }] } })
})

afterEach(() => {
  for (const dedup of dedupStores.splice(0)) dedup.destroy()
  if (originalConfigDir !== undefined) process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  else delete process.env.CLAUDE_CONFIG_DIR
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('reply routing', () => {
  async function bufferedReply() {
    const { runtime, port } = createRuntime({ deferredFlush: true })
    const delivered: Array<[string | undefined, string]> = []
    port.createResponse = () => {
      const anchor = currentReplyAnchor()
      return { async append(text) { delivered.push([anchor, text]) }, async finish() {} }
    }
    const frame = (msg: ServerMessage) => runtime.handleServerMessage(CHAT_ID, msg)
    await frame({ type: 'input_committed', messageUuid: 'A', replyAnchor: 'thread-A' })
    await frame({ type: 'input_turn_start', messageUuids: ['A'] })
    await frame({ type: 'content_delta', text: 'before' })
    return { frame, delivered, port }
  }

  it.each(['RUNTIME_BUSY', 'RUNTIME_GUIDE_UNSUPPORTED', 'STOP_TARGET_CHANGED'])('retains the original thread and buffered text after %s', async code => {
    const { delivered, frame } = await bufferedReply()
    await frame({ type: 'error', code, message: 'busy' })
    await frame({ type: 'content_delta', text: 'after' })
    await frame({ type: 'message_complete' })
    expect(delivered).toEqual([['thread-A', 'beforeafter']])
  })

  it('does not reuse an active reply receipt after reconnect and completion', async () => {
    const { delivered, frame } = await bufferedReply()
    await frame({ type: 'connected', sessionId: 'reconnected' })
    await frame({ type: 'input_committed', messageUuid: 'A', replyAnchor: 'thread-A' })
    await frame({ type: 'input_turn_snapshot', messageUuids: ['A'] })
    await frame({ type: 'message_complete' })
    await frame({ type: 'user_message_replay', messageUuid: 'A', content: 'late replay' })
    await frame({ type: 'content_delta', text: 'later' })
    await frame({ type: 'message_complete' })
    expect(delivered).toEqual([['thread-A', 'before'], [undefined, 'later']])
  })

  for (const snapshotOwner of ['A', 'desktop', 'unknown', 'legacy']) {
    it(`reconciles buffered output on an active snapshot owned by ${snapshotOwner}`, async () => {
      const { delivered, frame } = await bufferedReply()
      await frame({ type: 'connected', sessionId: 'reconnected' })
      await frame({ type: 'browser_activity', sessionId: 'reconnected', activities: [] })
      if (snapshotOwner !== 'legacy') {
        await frame({ type: 'input_turn_snapshot', messageUuids: snapshotOwner === 'unknown' ? [] : [snapshotOwner] })
      }
      await frame({ type: 'permission_requests_snapshot', turnActive: true, toolRequestIds: [] })
      await frame({ type: 'content_delta', text: 'after' })
      await frame({ type: 'message_complete' })
      expect(delivered).toEqual(snapshotOwner === 'A'
        ? [['thread-A', 'beforeafter']]
        : [['thread-A', 'before'], [undefined, 'after']])
    })
  }
  it.each(['A', 'B', 'unknown', 'legacy'])('routes opening runtime approvals after reconciling %s', async owner => {
    const { frame, delivered, port } = await bufferedReply()
    const targets: Array<string | undefined> = []
    port.sendNotice = async () => { targets.push(currentReplyAnchor()) }
    await frame({ type: 'connected', sessionId: 'reconnected', stopTurnId: owner })
    await frame({ type: 'browser_activity', sessionId: 'reconnected', activities: [] })
    const approval = { type: 'permission_request', requestId: 'runtime:turn:p', toolName: 'Read', input: {} }
    await frame({ type: 'runtime_turn', runtime: { kind: 'approval.requested', turnId: 'turn', requestId: 'p' } })
    await frame(approval)
    if (owner === 'A' || owner === 'B') {
      await frame({ type: 'input_committed', messageUuid: owner, replyAnchor: 'thread-' + owner })
    }
    if (owner !== 'legacy') {
      await frame({ type: 'input_turn_snapshot', messageUuids: owner === 'unknown' ? [] : [owner] })
    }
    await frame({ type: 'permission_requests_snapshot', turnActive: true, toolRequestIds: [approval.requestId] })
    await frame(approval)
    await frame({ type: 'content_delta', text: 'after' })
    await frame({ type: 'message_complete' })
    const anchor = owner === 'A' || owner === 'B' ? 'thread-' + owner : undefined
    expect(targets).toEqual([anchor])
    expect(delivered).toEqual([['thread-A', 'before'], [anchor, 'after']])
  })
  it('stops draining opening runtime approvals when the socket changes during a notice', async () => {
    const { runtime, bridge, port } = createRuntime()
    const frame = (msg: ServerMessage) => runtime.handleServerMessage(CHAT_ID, msg)
    const targets: Array<string | undefined> = []
    port.sendNotice = async () => {
      targets.push(currentReplyAnchor())
      if (targets.length === 1) bridge.connectSession(CHAT_ID, 'session')
    }
    const sync = async (id: string, requests: string[]) => {
      await frame({ type: 'connected', sessionId: 'session', stopTurnId: id })
      for (const requestId of requests) {
        await frame({ type: 'runtime_turn', runtime: { kind: 'approval.requested', turnId: 'turn', requestId } })
        await frame({ type: 'permission_request', requestId: 'runtime:turn:' + requestId, toolName: 'Read', input: {} })
      }
      await frame({ type: 'input_committed', messageUuid: id, replyAnchor: 'thread-' + id })
      await frame({ type: 'input_turn_snapshot', messageUuids: [id] })
    }
    bridge.connectSession(CHAT_ID, 'session')
    await sync('A', ['first', 'second'])
    expect(targets).toEqual(['thread-A'])
    await sync('A', ['first', 'second'])
    expect(targets).toEqual(['thread-A', 'thread-A'])
  })
  for (const replay of ['B', 'desktop', undefined]) {
    it(`hands off buffered tool-time output on replay of ${replay}`, async () => {
      const { delivered, frame } = await bufferedReply()
      await frame({ type: 'content_start', blockType: 'tool_use', toolName: 'Read' })
      if (replay === 'B') await frame({ type: 'input_committed', messageUuid: 'B', replyAnchor: 'thread-B' })
      await frame({ type: 'user_message_replay', messageUuid: replay, content: 'next' })
      await frame({ type: 'content_delta', text: 'after' })
      await frame({ type: 'message_complete' })
      // A duplicate replay after completion cannot revive a consumed receipt.
      await frame({ type: 'user_message_replay', messageUuid: replay, content: 'next' })
      await frame({ type: 'content_delta', text: 'later' })
      await frame({ type: 'message_complete' })
      expect(delivered).toEqual([['thread-A', 'before'], [replay === 'B' ? 'thread-B' : undefined, 'after'], [undefined, 'later']])
    })
  }
  for (const scenario of ['startup rejection', 'attachment rewrite', 'missed completion', 'next turn before flush', 'batched completion', 'legacy replay without identity']) {
    it(scenario, async () => {
      const { runtime, port, bridge } = createRuntime({ deferredFlush: scenario === 'next turn before flush' })
      const delivered: Array<string | undefined> = []
      port.sendNotice = async () => { delivered.push(currentReplyAnchor()) }
      port.createResponse = () => {
        const anchor = currentReplyAnchor()
        return { async append() { delivered.push(anchor) }, async finish() {} }
      }
      const frame = (msg: ServerMessage) => runtime.handleServerMessage(CHAT_ID, msg)
      const send = (anchor: string) => runtime.handleInbound({ chatId: CHAT_ID, userId: USER_ID,
        displayName: 'Tester', text: 'same', dedupKey: anchor, replyAnchor: anchor,
        attachments: anchor === 'B' ? [{ type: 'file', path: '/fixture/file' }] : [],
      })
      const commit = (anchor: string) => frame({ type: 'input_committed', messageUuid: anchor + '-uuid', replyAnchor: anchor })
      const start = (...anchors: string[]) => frame({ type: 'input_turn_start', messageUuids: anchors.map(a => a + '-uuid') })
      const delta = () => frame({ type: 'content_delta', text: 'answer' })
      const complete = () => frame({ type: 'message_complete' })
      await send('A')
      if (scenario === 'missed completion' || scenario === 'next turn before flush') {
        await commit('A')
        await start('A')
        await delta()
        if (scenario === 'missed completion') await frame({ type: 'permission_requests_snapshot', turnActive: false, toolRequestIds: [] })
      }
      await send('B')
      expect(bridge.sent).toHaveLength(2)
      if (scenario === 'startup rejection') {
        await frame({ type: 'error', code: 'CLI_START_FAILED', message: 'startup failed', replyAnchor: 'B' })
        await frame({ type: 'status', state: 'idle' })
        expect(delivered).toEqual(['B'])
      } else if (scenario === 'legacy replay without identity') {
        await frame({ type: 'user_message_replay', content: 'same' })
        await delta()
        await complete()
        expect(delivered).toEqual([undefined])
      } else if (scenario === 'batched completion') {
        await commit('A')
        await commit('B')
        await start('A', 'B')
        await frame({ type: 'user_message_replay', messageUuid: 'A-uuid', content: 'same' })
        await frame({ type: 'user_message_replay', messageUuid: 'B-uuid', content: 'same' })
        await delta()
        await complete()
        await start('desktop')
        await delta()
        await complete()
        expect(delivered).toEqual(['B', undefined])
      } else {
        await commit('B')
        if (scenario === 'next turn before flush') await start('B')
        await frame({ type: 'user_message_replay', messageUuid: 'B-uuid', content: 'same @"/fixture/file"' })
        await delta()
        await complete()
        expect(delivered).toEqual(scenario === 'attachment rewrite' ? ['B'] : ['A', 'B'])
      }
    })
  }
})

describe('ImChatRuntime authorization', () => {
  it.each(['/clear', '/stop'])('holds %s when access is revoked while restoring the session', async input => {
    const { runtime, bridge, httpClient, sessionStore } = createRuntime()
    sessionStore.set(CHAT_ID, 'original', tmpDir)
    httpClient.existingSessions.add('original')
    bridge.waitForOpen = async () => {
      writeAdapterConfig({})
      return true
    }
    await inbound(runtime, input)
    expect(bridge.getSessionId(CHAT_ID)).toBe('original')
    expect(bridge.sent).toEqual([])
    expect(bridge.stopped).toEqual([])
    expect(httpClient.releasedLeases).toEqual(httpClient.acquiredLeases)
  })

  it('refuses an unpaired sender and forwards nothing to the session', async () => {
    writeAdapterConfig({ wecom: { pairedUsers: [], allowedUsers: [] } })
    const { runtime, notices, bridge, httpClient } = createRuntime()

    await inbound(runtime, 'hello')

    expect(bridge.sent).toHaveLength(0)
    expect(notices[0]).toContain('未授权。请在 EchoFlow AgentMates 桌面端生成配对码')
    expect(httpClient.acquiredLeases).toEqual([])
  })

  it('pairs on a valid code and then forwards the next message', async () => {
    writeAdapterConfig({
      wecom: { pairedUsers: [], allowedUsers: [] },
      pairing: { code: 'ABC234', expiresAt: Date.now() + 60_000, createdAt: Date.now() },
    })
    const { runtime, notices, bridge } = createRuntime()

    await inbound(runtime, 'ABC234')
    expect(notices[0]).toContain('配对成功！现在可以与 EchoFlow AgentMates 对话了。')

    await inbound(runtime, 'hello there')
    expect(bridge.sent.map((item) => item.content)).toEqual(['hello there'])
  })

  it('does not consume a pairing code from an attachment caption', async () => {
    writeAdapterConfig({ pairing: { code: 'ABC234', expiresAt: Date.now() + 60_000 } })
    const { runtime, notices, httpClient } = createRuntime()
    await inbound(runtime, 'ABC234', { hasAttachments: true })
    expect(notices.at(-1)).toContain('未授权')
    expect(httpClient.acquiredLeases).toEqual([])
    expect(loadConfig().pairing.code).toBe('ABC234')
    await inbound(runtime, 'ABC234')
    expect(notices.at(-1)).toContain('配对成功')
  })

  // Both directions of the dedup rule: a replay is dropped, a genuine repeat
  // with its own id is not.
  it('drops a replayed message id but keeps a repeated message with a new id', async () => {
    const { runtime, bridge } = createRuntime()

    await inbound(runtime, 'same text', { dedupKey: 'm1' })
    await inbound(runtime, 'same text', { dedupKey: 'm1' })
    expect(bridge.sent).toHaveLength(1)

    await inbound(runtime, 'same text', { dedupKey: 'm2' })
    expect(bridge.sent).toHaveLength(2)
  })
})

describe('ImChatRuntime inbound power activity', () => {
  async function waitFor(check: () => boolean): Promise<void> {
    for (let attempts = 0; attempts < 100; attempts += 1) {
      if (check()) return
      await new Promise(resolve => setTimeout(resolve, 1))
    }
    throw new Error('Inbound fixture did not settle')
  }

  it('protects both a downloading message and a FIFO waiting message before handoff', async () => {
    const { runtime, bridge, httpClient } = createRuntime()
    const downloading = Promise.withResolvers<void>()
    const download = Promise.withResolvers<AttachmentRef[]>()
    const first = inbound(runtime, 'first', {
      hasAttachments: true,
      loadAttachments: () => {
        downloading.resolve()
        return download.promise
      },
    })
    let second: Promise<void> | undefined
    try {
      // A legacy socket can still be waiting for its initial snapshot.
      await Promise.race([downloading.promise, first])
      second = inbound(runtime, 'second')
      await waitFor(() => httpClient.acquiredLeases.length === 2)
      expect(httpClient.releasedLeases).toEqual([])
      expect(bridge.sent).toEqual([])
    } finally {
      download.resolve([])
      await Promise.all([first, second])
    }
    expect(bridge.sent.map(message => message.content)).toEqual(['first', 'second'])
    expect(bridge.sentLeaseIds).toEqual(httpClient.acquiredLeases)
    expect(new Set(bridge.sentLeaseIds).size).toBe(2)
    expect(httpClient.releasedLeases).toEqual([])
  })

  it('preserves FIFO even if the second lease response arrives first', async () => {
    const { runtime, bridge, httpClient } = createRuntime()
    let releaseFirst!: () => void
    let calls = 0
    httpClient.acquireLeaseHook = async () => {
      if (++calls === 1) await new Promise<void>(resolve => { releaseFirst = resolve })
    }
    const first = inbound(runtime, 'first')
    const second = inbound(runtime, 'second')
    await waitFor(() => calls === 2)
    expect(bridge.sent).toEqual([])
    releaseFirst()
    await Promise.all([first, second])
    expect(bridge.sent.map(message => message.content)).toEqual(['first', 'second'])
  })

  it.each(['command', 'send failure', 'download failure'])('releases a lease on %s without a server handoff', async outcome => {
    const { runtime, bridge, httpClient } = createRuntime()
    if (outcome === 'send failure') bridge.sendResult = false
    await inbound(runtime, outcome === 'command' ? '/help' : 'hello', outcome === 'download failure' ? {
      hasAttachments: true, loadAttachments: async () => { throw new Error('fixture download failed') },
    } : {})
    expect(httpClient.acquiredLeases).toHaveLength(1)
    expect(httpClient.releasedLeases).toEqual(httpClient.acquiredLeases)
    expect(bridge.sent).toEqual([])
  })

  it('transfers the /clear lease through its WebSocket command', async () => {
    const { runtime, bridge, httpClient } = createRuntime()
    await inbound(runtime, 'hello')
    await inbound(runtime, '/clear')
    expect(bridge.sentLeaseIds).toEqual(httpClient.acquiredLeases)
    expect(httpClient.releasedLeases).toEqual([])
  })

  it('keeps older 404 servers compatible without sending an unknown lease id', async () => {
    const { runtime, bridge, httpClient } = createRuntime()
    httpClient.leaseSupported = false
    await inbound(runtime, 'hello')
    expect(bridge.sent.map(message => message.content)).toEqual(['hello'])
    expect(bridge.sentLeaseIds).toEqual([undefined])
    expect(httpClient.releasedLeases).toEqual([])
  })

  it('refuses unprotected admission after a lease error without fetching attachments', async () => {
    const { runtime, bridge, httpClient, notices } = createRuntime()
    httpClient.acquireLeaseHook = async () => { throw new Error('activity lease unavailable') }
    let downloaded = false
    await inbound(runtime, 'hello', {
      hasAttachments: true, loadAttachments: async () => { downloaded = true; return [] },
    })
    expect(downloaded).toBe(false)
    expect(bridge.sent).toEqual([])
    expect(httpClient.createdSessions).toEqual([])
    expect(notices.join('\n')).toContain('activity lease unavailable')
    expect(httpClient.releasedLeases).toEqual([])
  })
})

describe('ImChatRuntime session lifecycle', () => {
  it('pauses on a damaged session map and only forwards new input after recovery', async () => {
    const { runtime, bridge, httpClient, sessionStore, notices } = createRuntime()
    sessionStore.set(CHAT_ID, 'original', tmpDir)
    httpClient.existingSessions.add('original')
    bridge.connectSession(CHAT_ID, 'original')
    const file = path.join(tmpDir, 'adapter-sessions.json')
    const original = fs.readFileSync(file)
    fs.writeFileSync(file, '{"truncated":')
    await inbound(runtime, 'do not replay')
    expect(httpClient.createdSessions).toEqual([])
    expect(bridge.sent).toEqual([])
    expect(bridge.resets).toEqual([])
    expect(notices.at(-1)).toContain('会话')
    expect(fs.readFileSync(file, 'utf8')).toBe('{"truncated":')
    fs.writeFileSync(file, original)
    await inbound(runtime, 'next input')
    expect(bridge.getSessionId(CHAT_ID)).toBe('original')
    expect(bridge.sent.map(message => message.content)).toEqual(['next input'])
  })

  it('keeps the live socket when /new cannot read the binding', async () => {
    const { runtime, bridge, httpClient, sessionStore, notices } = createRuntime({ accountId: 'current' })
    sessionStore.set(CHAT_ID, 'original', tmpDir)
    bridge.connectSession(CHAT_ID, 'original')
    const file = path.join(tmpDir, 'adapter-sessions.json')
    fs.writeFileSync(file, '{"broken":')
    await inbound(runtime, '/new')
    expect(notices.at(-1)).toContain('无法读取会话绑定')
    expect(bridge.getSessionId(CHAT_ID)).toBe('original')
    expect(bridge.resets).toEqual([])
    expect(httpClient.createdSessions).toEqual([])
    expect(fs.readFileSync(file, 'utf8')).toBe('{"broken":')
  })

  it.each([true, false])('does not route or erase a new binding after a stale session check returns %s', async exists => {
    const { runtime, bridge, httpClient, sessionStore, notices } = createRuntime()
    sessionStore.set(CHAT_ID, 'before', tmpDir)
    httpClient.sessionExists = async () => {
      sessionStore.set(CHAT_ID, 'selected', tmpDir)
      return exists
    }
    await inbound(runtime, 'do not redirect')
    expect(sessionStore.get(CHAT_ID)?.sessionId).toBe('selected')
    expect(notices.at(-1)).toContain('绑定已变更')
    expect(httpClient.createdSessions).toEqual([])
    expect(bridge.sent).toEqual([])
    expect(bridge.getSessionId(CHAT_ID)).toBeNull()
  })

  it.each(['exists', 'missing', 'open'])('leaves a replacement socket alone when recovery awaits %s', async stage => {
    const { runtime, bridge, httpClient, sessionStore, notices } = createRuntime()
    sessionStore.set(CHAT_ID, 'before', tmpDir)
    const selectedHandler = () => {}
    const select = () => {
      bridge.resetSession(CHAT_ID)
      bridge.connectSession(CHAT_ID, 'selected')
      bridge.onServerMessage(CHAT_ID, selectedHandler)
    }
    httpClient.sessionExists = async () => {
      if (stage !== 'open') select()
      return stage !== 'missing'
    }
    bridge.waitForOpen = async () => {
      if (stage === 'open') select()
      return true
    }
    await inbound(runtime, 'do not redirect')
    expect(bridge.sent).toEqual([])
    expect(httpClient.createdSessions).toEqual([])
    expect(bridge.getSessionId(CHAT_ID)).toBe('selected')
    expect(bridge.handlers.get(CHAT_ID)).toBe(selectedHandler)
    expect(sessionStore.get(CHAT_ID)?.sessionId).toBe('before')
    expect(notices.at(-1)).toContain('绑定已变更')
  })

  it('keeps the live bridge if the binding becomes unreadable during verification', async () => {
    const { runtime, bridge, httpClient, sessionStore, notices } = createRuntime()
    bridge.connectSession(CHAT_ID, 'original')
    const original = bridge.getSessionSignal(CHAT_ID)
    sessionStore.set(CHAT_ID, 'candidate', tmpDir)
    httpClient.sessionExists = async () => {
      fs.writeFileSync(path.join(tmpDir, 'adapter-sessions.json'), '{"incomplete":')
      return true
    }
    await inbound(runtime, 'hold')
    expect(bridge.getSessionSignal(CHAT_ID)).toBe(original)
    expect(bridge.sent).toEqual([])
    expect(notices.at(-1)).toContain('无法读取会话绑定')
  })

  it('reuses the same socket and handler if it opens during verification', async () => {
    const { runtime, bridge, httpClient, sessionStore } = createRuntime()
    sessionStore.set(CHAT_ID, 'before', tmpDir)
    bridge.connectSession(CHAT_ID, 'before')
    const handler = () => {}
    bridge.onServerMessage(CHAT_ID, handler)
    const original = bridge.getSessionSignal(CHAT_ID)
    spyOn(bridge, 'isSessionOpen').mockReturnValueOnce(false)
    httpClient.existingSessions.add('before')
    await inbound(runtime, 'same socket')
    expect(bridge.getSessionSignal(CHAT_ID)).toBe(original)
    expect(bridge.handlers.get(CHAT_ID)).toBe(handler)
    expect(bridge.sent.map(message => message.content)).toEqual(['same socket'])
  })

  it('holds input when an existing socket has the same ID but its project has changed', async () => {
    const { runtime, bridge, sessionStore, notices } = createRuntime()
    await inbound(runtime, 'original')
    const id = bridge.getSessionId(CHAT_ID)!
    const other = new SessionStore(path.join(tmpDir, 'adapter-sessions.json'))
    other.set(CHAT_ID, id, path.join(tmpDir, 'other'))
    await inbound(runtime, 'hold')
    expect(bridge.sent.map(item => item.content)).toEqual(['original'])
    expect(sessionStore.get(CHAT_ID)).toEqual(other.get(CHAT_ID))
    expect(notices.at(-1)).toContain('绑定已变更')
  })

  it.each(['directory', 'socket', '/clear', '/stop'])('keeps the original send target across an open-session handoff: %s', async change => {
    const { runtime, bridge, sessionStore, notices } = createRuntime()
    sessionStore.set(CHAT_ID, 'before', tmpDir)
    bridge.connectSession(CHAT_ID, 'before')
    const other = new SessionStore(path.join(tmpDir, 'adapter-sessions.json'))
    spyOn(bridge, 'isSessionOpen').mockImplementationOnce(() => {
      queueMicrotask(() => {
        if (change === 'directory') other.set(CHAT_ID, 'before', path.join(tmpDir, 'other'))
        else bridge.connectSession(CHAT_ID, 'before')
      })
      return true
    })
    await inbound(runtime, change.startsWith('/') ? change : 'hold')
    expect(bridge.sent).toEqual([])
    expect(bridge.stopped).toEqual([])
    expect(notices.at(-1)).toContain('绑定已变更')
  })

  it.each(['missing', '/new'])('protects a selection published before creation: %s', async mode => {
    const { runtime, bridge, sessionStore, httpClient, notices } = createRuntime()
    sessionStore.set(CHAT_ID, 'deleted-session', tmpDir)
    const other = new SessionStore(path.join(tmpDir, 'adapter-sessions.json'))
    if (mode === '/new') {
      const read = sessionStore.get.bind(sessionStore)
      spyOn(sessionStore, 'get').mockImplementationOnce(chat => {
        const previous = read(chat)
        other.set(chat, 'selected', tmpDir)
        return previous
      })
    } else {
      const remove = sessionStore.delete.bind(sessionStore)
      spyOn(sessionStore, 'delete').mockImplementationOnce((chat, expected) => {
        remove(chat, expected)
        other.set(chat, 'selected', tmpDir)
      })
    }
    await inbound(runtime, mode === '/new' ? mode : 'hold')
    expect(other.get(CHAT_ID)?.sessionId).toBe('selected')
    expect(httpClient.createdSessions).toEqual([])
    expect(bridge.sent).toEqual([])
    expect(notices.at(-1)).toContain('绑定已变更')
  })

  it('never overwrites a concurrent selection while creating a first session', async () => {
    const { runtime, bridge, httpClient, sessionStore, notices } = createRuntime({ accountId: 'bot' })
    const other = createRuntime({ accountId: 'bot' })
    httpClient.createSession = async () => {
      other.sessionStore.set(CHAT_ID, 'selected', tmpDir)
      return 'late'
    }
    await inbound(runtime, 'do not replay')
    expect(sessionStore.get(CHAT_ID)?.sessionId).toBe('selected')
    expect(bridge.sent).toEqual([])
    expect(notices.at(-1)).toContain('绑定已变更')
  })

  it('does not adopt a same-ID replacement between publishing and opening a new socket', async () => {
    const { runtime, bridge, sessionStore, notices } = createRuntime()
    const other = new SessionStore(path.join(tmpDir, 'adapter-sessions.json'))
    const publish = sessionStore.set.bind(sessionStore)
    spyOn(sessionStore, 'set').mockImplementationOnce((...args) => {
      const result = publish(...args)
      reselect(other)
      return result
    })
    await inbound(runtime, 'hold')
    expect(bridge.sent).toEqual([])
    expect(bridge.getSessionId(CHAT_ID)).toBeNull()
    expect(notices.at(-1)).toContain('绑定已变更')
  })

  it.each(['binding', 'socket'])('holds the first input if its %s changes while the new session opens', async change => {
    const { runtime, bridge, httpClient, sessionStore, notices } = createRuntime()
    bridge.waitForOpen = async () => {
      if (change === 'binding') sessionStore.set(CHAT_ID, 'selected', tmpDir)
      else bridge.connectSession(CHAT_ID, bridge.getSessionId(CHAT_ID)!)
      return true
    }
    await inbound(runtime, 'original')
    expect(bridge.sent).toEqual([])
    expect(httpClient.createdSessions).toHaveLength(1)
    expect(httpClient.releasedLeases).toEqual(httpClient.acquiredLeases)
    expect(notices.at(-1)).toContain('绑定已变更')
    if (change === 'binding') expect(sessionStore.get(CHAT_ID)?.sessionId).toBe('selected')
  })

  it.each(['rebuild', 'disk', 'same ID'])('holds an attachment across a change during download: %s', async change => {
    const { runtime, bridge, httpClient, sessionStore, notices } = createRuntime()
    sessionStore.set(CHAT_ID, 'before', tmpDir)
    httpClient.existingSessions.add('before')
    await inbound(runtime, 'original', {
      loadAttachments: async () => {
        if (change === 'rebuild') {
          await runtime.handleServerMessage(CHAT_ID, { type: 'error', message: 'Invalid signature in thinking block' })
        } else if (change === 'disk') sessionStore.set(CHAT_ID, 'selected', tmpDir)
        else bridge.connectSession(CHAT_ID, 'before')
        return [{ type: 'image', data: 'YQ==', mimeType: 'image/png' }]
      },
    })
    expect(bridge.sent).toEqual([])
    expect(httpClient.releasedLeases).toEqual(httpClient.acquiredLeases)
    expect(notices.at(-1)).toContain('绑定已变更')
    expect(runtime.getRuntimeState(CHAT_ID).state).toBe('idle')
  })

  it('reports an unreadable binding after the socket opens without sending queued input', async () => {
    const { runtime, bridge, httpClient, sessionStore, notices } = createRuntime()
    sessionStore.set(CHAT_ID, 'before', tmpDir)
    httpClient.existingSessions.add('before')
    const file = path.join(tmpDir, 'adapter-sessions.json')
    bridge.waitForOpen = async () => {
      fs.writeFileSync(file, '{"incomplete":')
      return true
    }
    await inbound(runtime, 'hold')
    expect(bridge.sent).toEqual([])
    expect(notices.at(-1)).toContain('无法读取会话绑定')
    expect(fs.readFileSync(file, 'utf8')).toBe('{"incomplete":')
  })

  it('holds input when a server deletion removes the binding during reconnect', async () => {
    const { runtime, bridge, httpClient, sessionStore } = createRuntime()
    sessionStore.set(CHAT_ID, 'before', tmpDir)
    httpClient.existingSessions.add('before')
    bridge.waitForOpen = async () => {
      new SessionStore(path.join(tmpDir, 'adapter-sessions.json')).deleteBySessionId('before')
      return true
    }
    await inbound(runtime, 'do not replay on another session')
    expect(sessionStore.get(CHAT_ID)).toBeNull()
    expect(bridge.getSessionId(CHAT_ID)).toBeNull()
    expect(httpClient.createdSessions).toEqual([])
    expect(bridge.sent).toEqual([])
  })

  it.each(['/status', '/stop', '/clear'])('reports a retryable disconnect for %s without changing the binding', async (command) => {
    const { runtime, bridge, httpClient, sessionStore, notices } = createRuntime()
    sessionStore.set(CHAT_ID, 'old-session', path.join(tmpDir, 'original-project'))
    httpClient.existingSessions.add('old-session')
    const original = sessionStore.get(CHAT_ID)
    bridge.waitForOpen = async () => false

    await inbound(runtime, command)

    expect(sessionStore.get(CHAT_ID)).toEqual(original)
    expect(httpClient.createdSessions).toEqual([])
    expect(bridge.sent).toEqual([])
    expect(bridge.stopped).toEqual([])
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('重试')
    expect(notices[0]).not.toContain('当前没有活动会话')
  })

  it.each(['timeout', 'error'])('preserves the stored session and project after a reconnect %s, then retries it', async (failure) => {
    const { runtime, bridge, httpClient, sessionStore, notices } = createRuntime()
    const workDir = path.join(tmpDir, 'original-project')
    sessionStore.set(CHAT_ID, 'old-session', workDir)
    httpClient.existingSessions.add('old-session')
    const original = sessionStore.get(CHAT_ID)
    let attempts = 0
    bridge.isSessionOpen = () => false
    bridge.waitForOpen = async () => {
      attempts += 1
      if (attempts === 1) {
        if (failure === 'error') throw new Error('connection failed')
        return false
      }
      return true
    }

    await inbound(runtime, 'continue')

    expect(sessionStore.get(CHAT_ID)).toEqual(original)
    expect(new SessionStore(path.join(tmpDir, 'adapter-sessions.json')).get(CHAT_ID)).toEqual(original)
    expect(httpClient.createdSessions).toEqual([])
    expect(bridge.sent).toEqual([])
    expect(notices.join('\n')).toContain('重试')

    await inbound(runtime, 'continue')

    expect(attempts).toBe(2)
    expect(bridge.getSessionId(CHAT_ID)).toBe('old-session')
    expect(sessionStore.get(CHAT_ID)).toEqual(original)
    expect(httpClient.createdSessions).toEqual([])
    expect(bridge.sent.map((item) => item.content)).toEqual(['continue'])
  })

  it.each(['outside', 'removed directory', 'bypass', 'denied', 'malformed', 'offline outside'])(
    'preserves an inaccessible conversation instead of sending to a default project: %s', async reason => {
      const allowed = path.join(tmpDir, 'allowed')
      fs.mkdirSync(allowed)
      const client = new AdapterHttpClient('ws://fixture.invalid', { allowedProjectRoots: [allowed] })
      const { runtime, bridge, sessionStore, notices } = createRuntime({ client, workDir: allowed })
      const dir = reason.endsWith('outside') ? tmpDir : reason === 'removed directory' ? path.join(allowed, 'removed') : allowed
      sessionStore.set(CHAT_ID, 'original', dir)
      const original = sessionStore.get(CHAT_ID)
      let blocked = true
      let created = 0
      const transport = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/power-activity-lease')) return Response.json({ ok: true })
        if (url.endsWith('/sessions')) {
          created++
          return Response.json({ sessionId: 'wrong-project' })
        }
        if (!url.endsWith('/sessions/original')) throw Error('Unexpected fixture request')
        if (!blocked) return Response.json({ workDir: dir })
        if (reason === 'denied') return new Response(null, { status: 403 })
        if (reason === 'malformed') return new Response('{')
        if (reason === 'offline outside') throw Error('fixture offline')
        return Response.json({ workDir: dir, permissionMode: reason === 'bypass' ? 'bypassPermissions' : 'default' })
      }, { preconnect: () => { throw Error('Unexpected fixture connection') } }))
      try {
        await inbound(runtime, 'sensitive input')
        expect(sessionStore.get(CHAT_ID)).toEqual(original)
        expect(created).toBe(0)
        expect(bridge.sent).toEqual([])
        expect(bridge.getSessionId(CHAT_ID)).toBeNull()
        expect(notices.at(-1)).toContain('已保留')
        expect(notices.at(-1)).not.toContain(tmpDir)
        blocked = false
        if (reason === 'removed directory') fs.mkdirSync(dir)
        const restored = createRuntime({
          client: new AdapterHttpClient('ws://fixture.invalid', { allowedProjectRoots: [tmpDir] }),
        })
        await inbound(restored.runtime, 'new input')
        expect(restored.bridge.getSessionId(CHAT_ID)).toBe('original')
        expect(restored.bridge.sent.map(message => message.content)).toEqual(['new input'])
      } finally {
        transport.mockRestore()
      }
    },
  )

  it('creates a replacement only when the stored session is confirmed missing', async () => {
    const { runtime, bridge, httpClient, sessionStore } = createRuntime()
    sessionStore.set(CHAT_ID, 'deleted-session', path.join(tmpDir, 'original-project'))

    await inbound(runtime, 'continue')

    expect(httpClient.createdSessions).toEqual([tmpDir])
    expect(sessionStore.get(CHAT_ID)?.sessionId).not.toBe('deleted-session')
    expect(bridge.sent.map((item) => item.content)).toEqual(['continue'])
  })

  it('creates a session on the first message and reuses it for the second', async () => {
    const { runtime, httpClient, bridge } = createRuntime()

    await inbound(runtime, 'first')
    await inbound(runtime, 'second')

    expect(httpClient.createdSessions).toEqual([tmpDir])
    expect(bridge.sent.map((item) => item.content)).toEqual(['first', 'second'])
  })

  it('keeps a bound session when the chosen project is inaccessible', async () => {
    const { runtime, sessionStore, httpClient, notices, bridge } = createRuntime()
    await inbound(runtime, 'hello')
    const previous = sessionStore.get(CHAT_ID)
    Object.assign(httpClient, {
      listRecentProjectsWithScope: async () => ({ projects: [{ realPath: tmpDir, projectName: 'visible' }], filteredCount: 1 }),
      matchProjectWithScope: async () => ({ issue: 'outside' }),
    })
    await inbound(runtime, '/projects')
    expect(notices.at(-1)).toContain('当前 IM 访问范围')
    await inbound(runtime, '/new /private/target')
    expect(notices.at(-1)).toContain('EchoFlow AgentMates 设置 → IM 接入')
    expect(notices.at(-1)).not.toContain('/private/target')
    expect(sessionStore.get(CHAT_ID)).toEqual(previous)
    expect(bridge.getSessionId(CHAT_ID)).toBe(previous!.sessionId)
  })

  it.each([true, false])('preserves a concurrent selection during /new project lookup, initially bound: %s', async bound => {
    const { runtime, bridge, httpClient, sessionStore, notices } = createRuntime()
    if (bound) {
      sessionStore.set(CHAT_ID, 'original', tmpDir)
      bridge.connectSession(CHAT_ID, 'original')
    }
    httpClient.matchProject = async () => {
      new SessionStore(path.join(tmpDir, 'adapter-sessions.json')).set(CHAT_ID, 'selected', tmpDir)
      return { project: { projectName: 'demo', realPath: tmpDir } }
    }
    await inbound(runtime, '/new demo')
    expect(sessionStore.get(CHAT_ID)?.sessionId).toBe('selected')
    expect(bridge.resets).toEqual([])
    expect(httpClient.createdSessions).toEqual([])
    expect(notices.at(-1)).toContain('绑定已变更')
  })

  it('starts a fresh session for /new and drops the previous binding', async () => {
    const { runtime, httpClient, bridge, sessionStore } = createRuntime()

    await inbound(runtime, 'first')
    const firstSessionId = sessionStore.get(CHAT_ID)?.sessionId

    await inbound(runtime, '/new')
    const secondSessionId = sessionStore.get(CHAT_ID)?.sessionId

    expect(httpClient.createdSessions).toHaveLength(2)
    expect(secondSessionId).not.toBe(firstSessionId)
    expect(bridge.resets).toContain(CHAT_ID)
  })

  it.each(['rejected', 'lost receipt', 'timeout', 'connect error', 'write error'])(
    'keeps the original binding and approval on /new after %s', async failure => {
      const { runtime, httpClient, bridge, sessionStore, notices } = createRuntime()
      await inbound(runtime, 'original')
      const previous = sessionStore.get(CHAT_ID)!
      const owner = bridge.getSessionSignal(CHAT_ID)
      await runtime.handleServerMessage(CHAT_ID, { type: 'permission_request', requestId: 'keep', toolName: 'Read', input: {} })
      const create = spyOn(httpClient, 'createSession')
      if (failure === 'rejected') create.mockRejectedValueOnce(Error('create refused'))
      if (failure === 'lost receipt') create.mockImplementationOnce(async () => {
        httpClient.existingSessions.add('accepted')
        throw Error('response lost')
      })
      if (failure === 'timeout') spyOn(bridge, 'waitForOpen').mockResolvedValueOnce(false)
      if (failure === 'connect error') spyOn(bridge, 'connectSession').mockImplementationOnce(() => { throw Error('offline') })
      if (failure === 'write error') spyOn(sessionStore, 'set').mockImplementationOnce(() => { throw Error('disk full') })
      const remove = spyOn(sessionStore, 'delete')
      await inbound(runtime, '/new')
      expect(sessionStore.get(CHAT_ID)).toEqual(previous)
      expect(remove).not.toHaveBeenCalled()
      expect(bridge.getSessionId(CHAT_ID)).toBe(previous.sessionId)
      if (failure === 'rejected' || failure === 'lost receipt') expect(bridge.getSessionSignal(CHAT_ID)).toBe(owner)
      expect(runtime.getRuntimeState(CHAT_ID).pendingPermissionCount).toBe(1)
      expect(notices.at(-1)).not.toContain('已新建会话')
      expect(create).toHaveBeenCalledTimes(1)
      expect(bridge.sent.map(item => item.content)).toEqual(['original'])
      await inbound(runtime, '/allow keep')
      expect(bridge.permissionResponses.map(item => item.requestId)).toEqual(['keep'])
    },
  )

  it('keeps the old socket and sends one /new POST if an accepted response loses its body', async () => {
    let posts = 0
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch(request) {
        const route = new URL(request.url).pathname
        if (route === '/api/sessions/power-activity-lease') return Response.json({ ok: true })
        if (route !== '/api/sessions' || request.method !== 'POST') return new Response(null, { status: 404 })
        posts++
        return new Response(null, { status: 201 })
      },
    })
    try {
      const client = new AdapterHttpClient('ws://127.0.0.1:' + server.port, { allowedProjectRoots: [tmpDir] })
      const { runtime, bridge, sessionStore, notices } = createRuntime({ client })
      sessionStore.set(CHAT_ID, 'original', tmpDir)
      const previous = sessionStore.get(CHAT_ID)
      expect(previous?.sessionId).toBe('original')
      bridge.connectSession(CHAT_ID, 'original')
      const owner = bridge.getSessionSignal(CHAT_ID)
      await inbound(runtime, '/new', { dedupKey: 'once' })
      expect(notices.at(-1)).toContain('/sessions')
      await inbound(runtime, '/new', { dedupKey: 'once' })
      await inbound(runtime, 'continue')
      expect(posts).toBe(1)
      expect(sessionStore.get(CHAT_ID)).toEqual(previous)
      expect(bridge.getSessionSignal(CHAT_ID)).toBe(owner)
      expect(bridge.sent.map(item => item.content)).toEqual(['continue'])
    } finally {
      server.stop(true)
    }
  })

  it.each([false, true])('cancels /new without a default directory while initially bound: %s', async bound => {
    const { runtime, bridge, sessionStore, httpClient, notices } = createRuntime({ workDir: '' })
    httpClient.projects = [{ projectName: 'demo', realPath: tmpDir }]
    if (bound) {
      sessionStore.set(CHAT_ID, 'old', tmpDir)
      bridge.connectSession(CHAT_ID, 'old')
    }
    const owner = bridge.getSessionSignal(CHAT_ID)
    const previous = sessionStore.get(CHAT_ID)
    await inbound(runtime, '/new')
    expect(notices.at(-1)).toContain('选择项目')
    await inbound(runtime, '/cancel')
    expect(sessionStore.get(CHAT_ID)).toEqual(previous)
    expect(bridge.getSessionSignal(CHAT_ID)).toBe(owner)
    expect(bridge.resets).toEqual([])
    expect(httpClient.createdSessions).toEqual([])
    expect(bridge.sent).toEqual([])
  })

  it.each(['first input', '/new'])('publishes only after open and discards provisional frames on timeout: %s', async input => {
    const { runtime, bridge, sessionStore, httpClient, notices } = createRuntime()
    if (input === '/new') sessionStore.set(CHAT_ID, 'original', tmpDir)
    const previous = sessionStore.get(CHAT_ID)
    const publish = spyOn(sessionStore, 'set')
    bridge.waitForOpen = async () => {
      await bridge.handlers.get(CHAT_ID)?.({
        type: 'permission_request', requestId: 'provisional', toolName: 'Read', input: {},
      })
      return false
    }
    await inbound(runtime, input)
    expect(publish).not.toHaveBeenCalled()
    expect(sessionStore.get(CHAT_ID)).toEqual(previous)
    expect(bridge.sent).toEqual([])
    expect(httpClient.createdSessions).toHaveLength(1)
    expect(notices.join('\n')).not.toContain('provisional')
    expect(notices.at(-1)).toContain('超时')
  })

  it('keeps the old binding on /new when a current server omits its initial snapshot', async () => {
    const { runtime, bridge, sessionStore, notices } = createRuntime()
    sessionStore.set(CHAT_ID, 'original', tmpDir)
    const previous = sessionStore.get(CHAT_ID)
    expect(previous?.sessionId).toBe('original')
    bridge.connectSession(CHAT_ID, 'original')
    bridge.waitForOpen = async () => {
      await bridge.handlers.get(CHAT_ID)?.({ type: 'connected', stopTurnId: null })
      return true
    }
    await inbound(runtime, '/new')
    expect(sessionStore.get(CHAT_ID)).toEqual(previous)
    expect(bridge.getSessionId(CHAT_ID)).toBe('original')
    expect(notices.at(-1)).toContain('等待会话状态超时')
    expect(bridge.sent).toEqual([])
  })

  it('keeps a cold binding behind ordinary access checks after /new times out', async () => {
    const { runtime, bridge, sessionStore, httpClient } = createRuntime()
    sessionStore.set(CHAT_ID, 'original', tmpDir)
    const previous = sessionStore.get(CHAT_ID)
    expect(previous?.sessionId).toBe('original')
    Object.assign(httpClient, { sessionAccess: async () => 'unavailable' })
    spyOn(bridge, 'waitForOpen').mockResolvedValueOnce(false)
    await inbound(runtime, '/new')
    await inbound(runtime, 'hold')
    expect(sessionStore.get(CHAT_ID)).toEqual(previous)
    expect(bridge.getSessionId(CHAT_ID)).toBeNull()
    expect(bridge.sent).toEqual([])
    expect(httpClient.createdSessions).toEqual([tmpDir])
  })

  it('pins the /new publication even when a legacy store setter returns void', async () => {
    const { runtime, bridge, sessionStore, notices } = createRuntime()
    const publish = sessionStore.set.bind(sessionStore)
    spyOn(sessionStore, 'set').mockImplementationOnce((...args) => { publish(...args) })
    await inbound(runtime, '/new')
    expect(notices.at(-1)).toContain('已新建会话')
    reselect(sessionStore)
    await inbound(runtime, 'hold')
    expect(notices.at(-1)).toContain('绑定已变更')
    expect(bridge.sent).toEqual([])
  })

  it.each([false, true])('holds concurrent recovery while /new opens, initially bound: %s', async bound => {
    const { runtime, bridge, sessionStore, httpClient, notices } = createRuntime()
    if (bound) {
      sessionStore.set(CHAT_ID, 'original', tmpDir)
      httpClient.existingSessions.add('original')
    }
    let recovery: Awaited<ReturnType<ImChatRuntime['ensureExistingSession']>> | undefined
    spyOn(bridge, 'waitForOpen').mockImplementationOnce(async () => {
      await bridge.handlers.get(CHAT_ID)?.({ type: 'permission_requests_snapshot', turnActive: false })
      recovery = await runtime.ensureExistingSession(CHAT_ID)
      return true
    })
    await inbound(runtime, '/new')
    expect(recovery?.status).toBe('unavailable')
    expect(notices.at(-1)).toContain('已新建会话')
    expect(bridge.getSessionId(CHAT_ID)).toBe('session-1-1')
    expect(sessionStore.get(CHAT_ID)?.sessionId).toBe('session-1-1')
    expect(httpClient.createdSessions).toEqual([tmpDir])
    expect(bridge.sent).toEqual([])
  })

  it('reconnects the old binding if the /new candidate closes before open', async () => {
    const { runtime, bridge, sessionStore, notices } = createRuntime()
    sessionStore.set(CHAT_ID, 'original', tmpDir)
    const previous = sessionStore.get(CHAT_ID)
    expect(previous?.sessionId).toBe('original')
    bridge.connectSession(CHAT_ID, 'original')
    bridge.waitForOpen = async () => {
      bridge.resetSession(CHAT_ID)
      return false
    }
    await inbound(runtime, '/new')
    expect(sessionStore.get(CHAT_ID)).toEqual(previous)
    expect(bridge.getSessionId(CHAT_ID)).toBe('original')
    expect(notices.at(-1)).toContain('/sessions')
    expect(bridge.sent).toEqual([])
  })

  it.each(['create', 'open'])('leaves a concurrent /resume socket and handler in place during /new %s', async stage => {
    const { runtime, bridge, sessionStore, httpClient, notices } = createRuntime()
    sessionStore.set(CHAT_ID, 'old', tmpDir)
    bridge.connectSession(CHAT_ID, 'old')
    httpClient.existingSessions.add('restored')
    httpClient.sessions = [{
      id: 'restored', title: 'History', workDir: tmpDir, workDirExists: true,
      projectPath: tmpDir, createdAt: '2026-08-01', modifiedAt: '2026-08-02', messageCount: 1,
    }]
    let selected: ReturnType<typeof bridge.handlers.get>
    const select = async () => {
      await inbound(runtime, '/sessions')
      await inbound(runtime, '/resume 1')
      selected = bridge.handlers.get(CHAT_ID)
    }
    const create = spyOn(httpClient, 'createSession').mockImplementationOnce(async () => {
      if (stage === 'create') await select()
      return 'late'
    })
    bridge.waitForOpen = async () => {
      if (bridge.getSessionId(CHAT_ID) === 'late') await select()
      else await bridge.handlers.get(CHAT_ID)?.({ type: 'permission_requests_snapshot', turnActive: false })
      return true
    }
    await runtime.startNewSession(CHAT_ID)
    expect(create).toHaveBeenCalledTimes(1)
    expect(selected).toBeDefined()
    expect(sessionStore.get(CHAT_ID)?.sessionId).toBe('restored')
    expect(bridge.getSessionId(CHAT_ID)).toBe('restored')
    expect(bridge.handlers.get(CHAT_ID)).toBe(selected)
    expect(notices.at(-1)).toContain('绑定已变更')
    expect(bridge.sent).toEqual([])
  })

  it('answers /status with the no-session text before any message', async () => {
    const { runtime, notices } = createRuntime()

    await inbound(runtime, '/status')

    expect(notices[0]).toContain('当前没有活动会话')
  })

  it('reports a disconnected stop transport and prompts for a snapshot-restored approval only once', async () => {
    const { runtime, bridge, notices } = createRuntime()
    await inbound(runtime, 'first')
    bridge.sendStopGeneration = () => false
    await inbound(runtime, '/stop')
    expect(notices.at(-1)).toContain('停止信号发送失败')
    await runtime.handleServerMessage(CHAT_ID, { type: 'permission_requests_snapshot', toolRequestIds: ['p'], turnActive: true })
    const request = { type: 'permission_request', requestId: 'p', toolName: 'Read', input: {} }
    await runtime.handleServerMessage(CHAT_ID, request)
    await runtime.handleServerMessage(CHAT_ID, request)
    expect(notices.filter(text => text.includes('[p]'))).toHaveLength(1)
  })

  it('sends a stop signal for /stop once a session exists', async () => {
    const { runtime, bridge } = createRuntime()

    await inbound(runtime, 'first')
    await inbound(runtime, '/stop')

    expect(bridge.stopped).toEqual([CHAT_ID])
  })

  it.each(['slack', 'qq', 'wecom'] as const)('%s keeps the replacement turn busy until completion despite late stop replies', async platform => {
    writeAdapterConfig({ [platform]: { allowedUsers: [USER_ID] } })
    const { runtime, port, busy, notices, bridge } = createRuntime()
    port.platform = platform
    const anchors: Array<string | undefined> = []
    port.sendNotice = async (_chat, text) => {
      notices.push(text)
      anchors.push(currentReplyAnchor())
    }
    await inbound(runtime, 'first')
    await runtime.handleInbound({
      chatId: CHAT_ID, userId: USER_ID, displayName: 'Tester',
      text: '/stop', dedupKey: 'stop-A', replyAnchor: 'command-A',
    })
    await inbound(runtime, '/stop', { dedupKey: 'stop-A' })
    const receive = bridge.handlers.get(CHAT_ID)!
    await receive({ type: 'message_complete' })
    await receive({ type: 'input_committed', messageUuid: 'B', replyAnchor: 'thread-B' })
    await receive({ type: 'input_turn_start', messageUuids: ['B'] })
    bridge.stopTurnId = 'B'
    await receive({ type: 'status', state: 'thinking', stopTurnId: 'B' })
    await receive({ type: 'error', code: 'STOP_TARGET_CHANGED', message: 'The stop target changed.' })
    expect(runtime.getRuntimeState(CHAT_ID).state).toBe('thinking')
    expect(busy.at(-1)).toBe(true)
    expect(notices.at(-1)).toContain('停止目标已变化')
    expect(anchors.at(-1)).toBe('command-A')
    await inbound(runtime, '停止', { dedupKey: 'stop-B' })
    expect(bridge.stopped).toEqual([CHAT_ID, CHAT_ID])
    await receive({ type: 'stop_accepted' })
    expect(notices.at(-1)).toContain('已接受停止请求')
    expect(anchors.at(-1)).toBeUndefined()
    expect(runtime.getRuntimeState(CHAT_ID).state).toBe('thinking')
    expect(busy.at(-1)).toBe(true)
    await receive({ type: 'message_complete' })
    expect(busy.at(-1)).toBe(false)
    expect(runtime.getRuntimeState(CHAT_ID).state).toBe('idle')
  })

  it.each(['reconnect', 'replacement', 'rebind'])('does not retarget a queued stop after %s', async change => {
    const { runtime, bridge, httpClient, notices, sessionStore } = createRuntime()
    const gate = Promise.withResolvers<void>()
    try {
      await inbound(runtime, 'first')
      httpClient.acquireLeaseHook = () => gate.promise
      const stopping = inbound(runtime, '/stop')
      if (change === 'reconnect') bridge.connectSession(CHAT_ID, bridge.getSessionId(CHAT_ID)!)
      else if (change === 'rebind') sessionStore.set(CHAT_ID, bridge.getSessionId(CHAT_ID)!, path.join(tmpDir, 'other'))
      else bridge.stopTurnId = 'B'
      gate.resolve()
      await stopping
      expect(bridge.stopped).toEqual([])
      expect(notices.at(-1)).toContain('停止目标已变化')
    } finally {
      gate.resolve()
    }
  })

  it.each(['legacy', 'changed', 'replaced while opening', 'modern'])('checks a cold stop against its original binding and handshake (%s)', async mode => {
    const { runtime, bridge, sessionStore, httpClient } = createRuntime()
    httpClient.existingSessions = new Set(['original', 'replacement'])
    sessionStore.set(CHAT_ID, 'original', tmpDir)
    bridge.stopTurnId = mode === 'modern' ? 'B' : LEGACY_STOP
    if (mode === 'replaced while opening') {
      bridge.waitForOpen = async () => {
        bridge.connectSession(CHAT_ID, 'replacement')
        return true
      }
    }
    const stopping = inbound(runtime, '/stop')
    if (mode === 'changed') sessionStore.set(CHAT_ID, 'replacement', tmpDir)
    await stopping
    expect(bridge.stopped).toEqual(mode === 'legacy' ? [CHAT_ID] : [])
  })

  it('does not send a cold legacy stop to a replacement socket for the same session', async () => {
    const { runtime, bridge, sessionStore, httpClient, notices } = createRuntime()
    sessionStore.set(CHAT_ID, 'original', tmpDir)
    httpClient.existingSessions.add('original')
    bridge.stopTurnId = LEGACY_STOP
    const restore = runtime.ensureExistingSession.bind(runtime)
    spyOn(runtime, 'ensureExistingSession').mockImplementationOnce(async chatId => {
      const result = await restore(chatId)
      bridge.connectSession(chatId, 'original')
      return result
    })
    await inbound(runtime, '/stop')
    expect(bridge.stopped).toEqual([])
    expect(notices.at(-1)).toContain('绑定已变更')
  })

  it('keeps the live turn busy when stop admission fails', async () => {
    const { runtime, httpClient, bridge, busy, notices } = createRuntime()
    await inbound(runtime, 'first')
    httpClient.acquireLeaseHook = async () => { throw new Error('fixture lease unavailable') }
    const log = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await inbound(runtime, '/stop')
      expect(bridge.stopped).toEqual([])
      expect(notices.at(-1)).toContain('fixture lease unavailable')
      expect(busy.at(-1)).toBe(true)
    } finally {
      log.mockRestore()
    }
  })

  it('reports an unreadable binding when capturing a stop without interrupting the live turn', async () => {
    const { runtime, bridge, busy, notices } = createRuntime({ accountId: 'current' })
    await inbound(runtime, 'first')
    const socket = bridge.getSessionSignal(CHAT_ID)!
    const file = path.join(tmpDir, 'adapter-sessions.json')
    const original = fs.readFileSync(file)
    fs.writeFileSync(file, '{"broken":')

    await inbound(runtime, '/stop')
    expect(notices.at(-1)).toContain('无法读取会话绑定')
    expect(bridge.stopped).toEqual([])
    expect(bridge.getSessionSignal(CHAT_ID)).toBe(socket)
    expect(socket.aborted).toBe(false)
    expect(busy.at(-1)).toBe(true)
    expect(fs.readFileSync(file, 'utf8')).toBe('{"broken":')

    fs.writeFileSync(file, original)
    await inbound(runtime, '/stop')
    expect(bridge.stopped).toEqual([CHAT_ID])
  })

  it('does not attribute overlapping stop replies to the wrong thread', async () => {
    const { runtime, port, bridge } = createRuntime()
    const replies: Array<string | undefined> = []
    port.sendNotice = async () => { replies.push(currentReplyAnchor()) }
    await inbound(runtime, 'first')
    const receive = bridge.handlers.get(CHAT_ID)!
    for (const turn of ['A', 'B']) {
      bridge.stopTurnId = turn
      await receive({ type: 'status', state: 'thinking', stopTurnId: turn })
      await runtime.handleInbound({
        chatId: CHAT_ID, userId: USER_ID, displayName: 'Tester',
        text: '/stop', dedupKey: turn, replyAnchor: turn,
      })
    }
    expect(bridge.stopped).toHaveLength(2)
    await receive({ type: 'error', code: 'STOP_TARGET_CHANGED', message: 'late' })
    await receive({ type: 'stop_accepted' })
    expect(replies).toEqual(['A', 'B'])
  })

  it('leaves a stop pending until an inactive snapshot releases the busy indicator', async () => {
    const { runtime, bridge, busy } = createRuntime()
    await inbound(runtime, 'first')
    await inbound(runtime, '/stop')
    const receive = bridge.handlers.get(CHAT_ID)!
    await receive({ type: 'stop_accepted' })
    expect(busy.at(-1)).toBe(true)
    await receive({ type: 'permission_requests_snapshot', turnActive: false, toolRequestIds: [] })
    expect(runtime.getRuntimeState(CHAT_ID).state).toBe('idle')
    expect(busy.at(-1)).toBe(false)
  })

  it.each(['cleared', 'failed', 'not_sent', 'unknown', 'unconfirmed', 'rebound', 'reconnected'] as const)(
    'cleans up only the confirmed /clear target after %s', async outcome => {
      const { runtime, bridge, sessionStore, notices, httpClient } = createRuntime()
      sessionStore.set(CHAT_ID, 'original', tmpDir)
      bridge.connectSession(CHAT_ID, 'original')
      await runtime.handleServerMessage(CHAT_ID, { type: 'permission_request', requestId: 'keep', toolName: 'Read', input: {} })
      const receipt = Promise.withResolvers<ClearResult>()
      const clear = spyOn(bridge, 'sendClear').mockReturnValueOnce(receipt.promise)
      const pending = inbound(runtime, '/clear')
      try {
        await Bun.sleep(0)
        expect(runtime.getRuntimeState(CHAT_ID).pendingPermissionCount).toBe(1)
        expect(notices.at(-1)).not.toContain('已清空')
        if (outcome === 'rebound') reselect(sessionStore)
        if (outcome === 'reconnected') bridge.connectSession(CHAT_ID, 'original')
      } finally {
        receipt.resolve(outcome === 'rebound' || outcome === 'reconnected' ? 'cleared' : outcome)
        await pending
      }
      expect(clear).toHaveBeenCalledTimes(1)
      expect(httpClient.createdSessions).toEqual([])
      expect(runtime.getRuntimeState(CHAT_ID).pendingPermissionCount).toBe(outcome === 'cleared' ? 0 : 1)
      if (outcome === 'cleared') expect(notices.at(-1)).toContain('已清空')
      else expect(notices.at(-1)).not.toContain('已清空')
      if (outcome === 'failed') expect(notices.at(-1)).toContain('清空失败')
      if (outcome === 'unconfirmed') expect(notices.at(-1)).toContain('已发送')
      if (outcome === 'unknown') expect(notices.at(-1)).toContain('未确认')
      if (outcome === 'not_sent') expect(httpClient.releasedLeases).toEqual(httpClient.acquiredLeases)
    },
  )

  it.each(['binding', 'socket'])('holds /clear if its queued %s is replaced', async change => {
    const { runtime, bridge, sessionStore, notices, httpClient } = createRuntime()
    sessionStore.set(CHAT_ID, 'original', tmpDir)
    bridge.connectSession(CHAT_ID, 'original')
    httpClient.acquireLeaseHook = async () => {
      if (change === 'binding') reselect(sessionStore)
      else bridge.connectSession(CHAT_ID, 'original')
    }
    await inbound(runtime, '/clear')
    expect(bridge.sent).toEqual([])
    expect(notices.at(-1)).toContain('绑定已变更')
  })

  it('keeps the original restore notice for /clear on an unscoped legacy binding', async () => {
    const { runtime, bridge, notices } = createRuntime({ accountId: 'fixture' })
    const legacy = new SessionStore(path.join(tmpDir, 'adapter-sessions.json'))
    legacy.set(CHAT_ID, 'legacy', tmpDir)
    const original = legacy.get(CHAT_ID)
    expect(original?.sessionId).toBe('legacy')
    await inbound(runtime, '/clear')
    expect(notices.at(-1)).toContain('旧会话绑定缺少账号信息')
    expect(legacy.get(CHAT_ID)).toEqual(original)
    expect(bridge.sent).toEqual([])
  })

  it('forwards /clear into the live session instead of recreating it', async () => {
    const { runtime, bridge, httpClient } = createRuntime()

    await inbound(runtime, 'first')
    await inbound(runtime, '/clear')

    expect(httpClient.createdSessions).toHaveLength(1)
    expect(bridge.sent.map((item) => item.content)).toEqual(['first', '/clear'])
  })
})

describe('ImChatRuntime server stream', () => {
  it('streams deltas into one response and finishes it exactly once', async () => {
    const { runtime, responses } = createRuntime()

    await runtime.handleServerMessage(CHAT_ID, { type: 'content_start', blockType: 'text' })
    await runtime.handleServerMessage(CHAT_ID, { type: 'content_delta', text: 'Hello ' })
    await runtime.handleServerMessage(CHAT_ID, { type: 'content_delta', text: 'world' })
    await runtime.handleServerMessage(CHAT_ID, { type: 'message_complete' })

    expect(responses).toHaveLength(1)
    expect(responses[0]!.appended.join('')).toBe('Hello world')
    expect(responses[0]!.finished).toBe(1)
  })

  it('opens a new response for the next turn', async () => {
    const { runtime, responses } = createRuntime()

    await runtime.handleServerMessage(CHAT_ID, { type: 'content_delta', text: 'one' })
    await runtime.handleServerMessage(CHAT_ID, { type: 'message_complete' })
    await runtime.handleServerMessage(CHAT_ID, { type: 'content_delta', text: 'two' })
    await runtime.handleServerMessage(CHAT_ID, { type: 'message_complete' })

    expect(responses).toHaveLength(2)
    expect(responses[1]!.appended.join('')).toBe('two')
  })

  it('closes the in-flight reply before asking for permission', async () => {
    const { runtime, responses, notices } = createRuntime()

    await runtime.handleServerMessage(CHAT_ID, { type: 'content_delta', text: 'about to run' })
    await runtime.handleServerMessage(CHAT_ID, {
      type: 'permission_request',
      requestId: 'req-1',
      toolName: 'Bash',
      input: { command: 'ls' },
    })

    expect(responses[0]!.finished).toBe(1)
    expect(notices.join('\n')).toContain('req-1')
  })

  it('retries a confirmed undelivered approval once on concurrent replay, keeping one pending decision', async () => {
    const { runtime, port, notices } = createRuntime()
    const request = { type: 'permission_request', requestId: 'retry', toolName: 'Bash', input: {} }
    const first = Promise.withResolvers<void>()
    let attempts = 0
    port.sendNotice = async (_chatId, text) => {
      if (++attempts === 1) return first.promise
      notices.push(text)
    }
    const original = runtime.handleServerMessage(CHAT_ID, request)
    await runtime.handleServerMessage(CHAT_ID, request)
    first.reject(new NoticeNotDeliveredError('rate limited'))
    await expect(original).rejects.toThrow('rate limited')
    expect(attempts).toBe(1)
    await runtime.handleServerMessage(CHAT_ID, {
      type: 'permission_requests_snapshot', turnActive: true, toolRequestIds: ['retry'],
    })
    await Promise.all([runtime.handleServerMessage(CHAT_ID, request), runtime.handleServerMessage(CHAT_ID, request)])
    await runtime.handleServerMessage(CHAT_ID, request)
    expect(notices).toEqual([expect.stringContaining('[retry]')])
    expect(runtime.getRuntimeState(CHAT_ID).pendingPermissionCount).toBe(1)
  })

  it('ignores late notice failures after the chat binding is cleared', async () => {
    const { runtime, port, notices } = createRuntime()
    const request = { type: 'permission_request', requestId: 'reused', toolName: 'Bash', input: {} }
    const started = Promise.withResolvers<void>()
    const delayed = Promise.withResolvers<void>()
    const send = port.sendNotice
    port.sendNotice = async () => {
      started.resolve()
      await delayed.promise
    }
    const old = runtime.handleServerMessage(CHAT_ID, request)
    await started.promise
    runtime.clearTransientChatState(CHAT_ID)
    port.sendNotice = send
    await runtime.handleServerMessage(CHAT_ID, request)
    delayed.reject(new NoticeNotDeliveredError('old binding'))
    await expect(old).rejects.toThrow('old binding')
    await runtime.handleServerMessage(CHAT_ID, request)
    expect(notices).toHaveLength(1)
    expect(runtime.getRuntimeState(CHAT_ID).pendingPermissionCount).toBe(1)
  })

  it('keeps the approval deduplicated if delivery is uncertain', async () => {
    const { runtime, port, notices } = createRuntime()
    const request = { type: 'permission_request', requestId: 'uncertain', toolName: 'Bash', input: {} }
    port.sendNotice = async (_chatId, text) => {
      notices.push(text)
      throw new Error('timeout')
    }
    await expect(runtime.handleServerMessage(CHAT_ID, request)).rejects.toThrow('timeout')
    await runtime.handleServerMessage(CHAT_ID, request)
    expect(notices).toHaveLength(1)
    expect(runtime.getRuntimeState(CHAT_ID).pendingPermissionCount).toBe(1)
  })

  it('asks once when the server re-announces the same request with a new auto-answer deadline', async () => {
    const { runtime, notices } = createRuntime()
    const request = { type: 'permission_request' as const, requestId: 'ask-1', toolName: 'AskUserQuestion', input: { questions: [] } }

    await runtime.handleServerMessage(CHAT_ID, request)
    await runtime.handleServerMessage(CHAT_ID, { ...request, autoAnswerDeadline: Date.now() + 60_000 })

    expect(notices.filter(notice => notice.includes('ask-1'))).toHaveLength(1)
  })

  it.each(['1', '/always reused'])('pins queued %s to the approval instance visible at admission', async reply => {
    const { runtime, bridge, notices, httpClient } = createRuntime()
    await inbound(runtime, 'start')
    const request = { type: 'permission_request', requestId: 'reused', toolName: 'Read', input: {}, requestInstanceId: 'a' }
    await runtime.handleServerMessage(CHAT_ID, request)
    const lease = Promise.withResolvers<void>()
    httpClient.acquireLeaseHook = () => lease.promise
    const queued = inbound(runtime, reply)
    const next = { ...request, requestInstanceId: 'b', toolName: 'Bash', input: { command: 'pwd' } }
    try {
      await runtime.handleServerMessage(CHAT_ID, next)
      await runtime.handleServerMessage(CHAT_ID, { ...next, autoAnswerDeadline: null })
    } finally {
      lease.resolve()
      await queued
    }
    expect(bridge.permissionResponses).toEqual([])
    expect(bridge.sent.map(item => item.content)).toEqual(['start'])
    expect(notices.filter(text => text.includes('[reused]'))).toEqual([
      expect.stringContaining('Read'), expect.stringContaining('Bash'),
    ])
    await runtime.handleServerMessage(CHAT_ID, {
      type: 'permission_resolved', permissionType: 'tool', requestId: 'reused', requestInstanceId: 'a',
    })
    expect(runtime.getRuntimeState(CHAT_ID).pendingPermissionCount).toBe(1)
    await inbound(runtime, '3')
    expect(bridge.permissionResponses).toEqual([{ requestId: 'reused', allowed: false, rule: undefined }])
  })

  it('drops queued decisions and late approval notices after a same-ID binding replacement', async () => {
    const { runtime, bridge, httpClient, sessionStore, notices } = createRuntime()
    await inbound(runtime, 'original')
    const frame = bridge.handlers.get(CHAT_ID)!
    const request = { type: 'permission_request', requestId: 'r', requestInstanceId: 'a', toolName: 'Read', input: {} }
    await frame(request)
    const gate = Promise.withResolvers<void>()
    httpClient.acquireLeaseHook = () => gate.promise
    const queued = inbound(runtime, '1')
    try {
      reselect(sessionStore)
    } finally {
      gate.resolve()
      await queued
    }
    expect(bridge.permissionResponses).toEqual([])
    const count = notices.length
    await frame({ ...request, requestInstanceId: 'b' })
    expect(notices).toHaveLength(count)
    expect(runtime.getRuntimeState(CHAT_ID).pendingPermissionCount).toBe(1)
  })

  it('drops opening runtime approvals buffered before a same-ID binding replacement', async () => {
    const { runtime, bridge, sessionStore, notices } = createRuntime()
    await inbound(runtime, 'original')
    const frame = bridge.handlers.get(CHAT_ID)!
    await frame({ type: 'connected', sessionId: bridge.getSessionId(CHAT_ID) })
    await frame({ type: 'permission_request', requestId: 'runtime:turn:r', toolName: 'Read', input: {} })
    reselect(sessionStore)
    await frame({ type: 'input_turn_snapshot', messageUuids: ['original'] })
    expect(runtime.getRuntimeState(CHAT_ID).pendingPermissionCount).toBe(0)
    expect(notices).toEqual([])
  })

  it('routes a numeric reply to the single pending permission request', async () => {
    const { runtime, bridge } = createRuntime()

    await inbound(runtime, 'run something')
    await runtime.handleServerMessage(CHAT_ID, {
      type: 'permission_request',
      requestId: 'req-1',
      toolName: 'Bash',
      input: { command: 'ls' },
    })
    await inbound(runtime, '1')

    expect(bridge.permissionResponses).toEqual([{ requestId: 'req-1', allowed: true, rule: undefined }])
  })

  it('locks an approval already submitted by another client on cold sync', async () => {
    const { runtime, bridge, notices } = createRuntime()
    await inbound(runtime, 'run something')
    const request = { type: 'permission_request', requestId: 'req-1', toolName: 'Read', input: {}, submitting: true }
    await runtime.handleServerMessage(CHAT_ID, request)
    await runtime.handleServerMessage(CHAT_ID, { type: 'permission_requests_snapshot', toolRequestIds: ['req-1'], turnActive: true })
    expect(notices).toEqual([])
    await inbound(runtime, '/allow req-1')
    expect(bridge.permissionResponses).toHaveLength(0)
    expect(notices.at(-1)).toContain('等待')
    await runtime.handleServerMessage(CHAT_ID, {
      type: 'error', code: 'RUNTIME_CONFIG_INVALID', message: 'rejected',
      requestId: 'req-1', permissionType: 'tool', approvalOutcome: 'rejected',
    })
    await inbound(runtime, '/allow req-1')
    expect(bridge.permissionResponses).toEqual([{ requestId: 'req-1', allowed: true, rule: undefined }])
  })

  it('retains a sent decision until owner resolution and never reports it as approved', async () => {
    const { runtime, bridge, notices } = createRuntime()
    await inbound(runtime, 'run something')
    await runtime.handleServerMessage(CHAT_ID, { type: 'permission_request', requestId: 'req-1', toolName: 'Bash', input: {} })
    await inbound(runtime, '1')
    expect(runtime.getRuntimeState(CHAT_ID).pendingPermissionCount).toBe(1)
    expect(notices.at(-1)).toContain('等待')
    await inbound(runtime, '1')
    expect(bridge.permissionResponses).toHaveLength(1)
    await runtime.handleServerMessage(CHAT_ID, { type: 'error', code: 'RUNTIME_CONFIG_INVALID', message: 'invalid', requestId: 'req-1', permissionType: 'tool', approvalOutcome: 'rejected' })
    await inbound(runtime, '1')
    expect(bridge.permissionResponses).toHaveLength(2)
    await runtime.handleServerMessage(CHAT_ID, { type: 'permission_resolved', requestId: 'req-1', permissionType: 'tool' })
    expect(runtime.getRuntimeState(CHAT_ID).pendingPermissionCount).toBe(0)
  })

  it('keeps an indeterminate send locked and synchronizes only its existing owner', async () => {
    const { runtime, bridge, notices } = createRuntime()
    await inbound(runtime, 'run something')
    await runtime.handleServerMessage(CHAT_ID, { type: 'permission_request', requestId: 'req-1', toolName: 'Bash', input: {} })
    const send = spyOn(bridge, 'sendPermissionResponse').mockImplementation(() => { throw new Error('transport may have accepted') })
    try {
      await inbound(runtime, '1')
      expect(notices.at(-1)).toContain('等待')
      expect(bridge.syncRequests).toEqual([CHAT_ID])
      await inbound(runtime, '1')
      expect(send).toHaveBeenCalledTimes(1)
      await runtime.handleServerMessage(CHAT_ID, { type: 'error', code: 'APPROVAL_UNCERTAIN', message: 'uncertain', requestId: 'req-1', permissionType: 'tool', approvalOutcome: 'uncertain' })
      expect(bridge.syncRequests).toEqual([CHAT_ID, CHAT_ID])
      await runtime.handleServerMessage(CHAT_ID, { type: 'permission_resolved', requestId: 'req-1', permissionType: 'computer_use' })
      await runtime.handleServerMessage(CHAT_ID, { type: 'permission_requests_snapshot', turnActive: false })
      await runtime.handleServerMessage(CHAT_ID, { type: 'permission_requests_snapshot', toolRequestIds: [null], turnActive: false })
      await inbound(runtime, '1')
      expect(send).toHaveBeenCalledTimes(1)
      expect(runtime.getRuntimeState(CHAT_ID).pendingPermissionCount).toBe(1)
      runtime.clearTransientChatState(CHAT_ID)
      await runtime.handleServerMessage(CHAT_ID, { type: 'permission_request', requestId: 'req-1', toolName: 'Bash', input: {} })
      await inbound(runtime, '1')
      expect(send).toHaveBeenCalledTimes(2)
    } finally { send.mockRestore() }
  })

  it.each(['permission_resolved', 'permission_requests_snapshot'])('ends the waiting notice once on authoritative %s, not on transport send', async (type) => {
    const { runtime, notices } = createRuntime()
    await runtime.handleServerMessage(CHAT_ID, { type: 'permission_request', requestId: 'settled', toolName: 'Bash', input: {} })
    await inbound(runtime, '/deny settled')
    expect(notices.at(-1)).toContain('等待')
    const resolved = type === 'permission_resolved'
      ? { type, requestId: 'settled', permissionType: 'tool', allowed: false }
      : { type, toolRequestIds: [], turnActive: false }
    await runtime.handleServerMessage(CHAT_ID, resolved)
    expect(notices.at(-1)).toContain('不再等待')
    expect(notices.at(-1)).toContain('settled')
    const count = notices.length
    await runtime.handleServerMessage(CHAT_ID, resolved)
    expect(notices).toHaveLength(count)
    expect(runtime.getRuntimeState(CHAT_ID).pendingPermissionCount).toBe(0)
  })

  it('records a permanent allow separately from a one-shot allow', async () => {
    const { runtime, bridge } = createRuntime()

    await inbound(runtime, 'run something')
    await runtime.handleServerMessage(CHAT_ID, {
      type: 'permission_request',
      requestId: 'req-2',
      toolName: 'Bash',
      input: {},
    })
    await inbound(runtime, '2')

    expect(bridge.permissionResponses).toEqual([{ requestId: 'req-2', allowed: true, rule: 'always' }])
  })

  it('rejects a decision for a request that is not pending', async () => {
    const { runtime, bridge, notices } = createRuntime()

    await inbound(runtime, 'hello')
    await inbound(runtime, '/allow req-missing')

    expect(bridge.permissionResponses).toHaveLength(0)
    expect(notices.join('\n')).toContain('req-missing')
  })

  it.each(['rebound', 'deleted', 'same ID', 'same ID before error'])('rejects a rebuild from an obsolete binding: %s', async stage => {
    const { runtime, port, bridge, sessionStore, httpClient } = createRuntime()
    await inbound(runtime, 'original')
    const original = bridge.getSessionId(CHAT_ID)!
    const owner = bridge.getSessionSignal(CHAT_ID)
    const other = new SessionStore(path.join(tmpDir, 'adapter-sessions.json'))
    const project = path.join(tmpDir, 'selected')
    if (stage === 'rebound') other.set(CHAT_ID, 'selected', project)
    if (stage === 'deleted') other.deleteBySessionId(original)
    if (stage === 'same ID before error') other.set(CHAT_ID, original, project)
    if (stage === 'same ID') port.sendNotice = async () => { other.set(CHAT_ID, original, project) }
    await runtime.handleServerMessage(CHAT_ID, { type: 'error', message: 'Invalid signature in thinking block' })
    expect(httpClient.createdSessions).toHaveLength(1)
    expect(bridge.getSessionSignal(CHAT_ID)).toBe(owner)
    if (stage === 'deleted') expect(sessionStore.get(CHAT_ID)).toBeNull()
    else expect(sessionStore.get(CHAT_ID)).toMatchObject({
      sessionId: stage === 'rebound' ? 'selected' : original, workDir: project,
    })
  })

  it('gives /new priority while the requested project is being looked up', async () => {
    const { runtime, bridge, sessionStore, httpClient, notices } = createRuntime()
    await inbound(runtime, 'original')
    const automatic = Promise.withResolvers<string>()
    const creating = Promise.withResolvers<void>()
    const lookingUp = Promise.withResolvers<void>()
    const project = Promise.withResolvers<void>()
    const realPath = path.join(tmpDir, 'manual')
    httpClient.createSession = workDir => {
      if (workDir === realPath) return Promise.resolve('manual')
      creating.resolve()
      return automatic.promise
    }
    httpClient.matchProject = async () => {
      lookingUp.resolve()
      await project.promise
      return { project: { projectName: 'manual', realPath } }
    }
    const error = runtime.handleServerMessage(CHAT_ID, { type: 'error', message: 'Invalid signature in thinking block' })
    await creating.promise
    const starting = inbound(runtime, '/new manual')
    try {
      await lookingUp.promise
      automatic.resolve('auto')
      await error
    } finally {
      automatic.resolve('auto')
      project.resolve()
      await Promise.all([error, starting])
    }
    expect(sessionStore.get(CHAT_ID)).toMatchObject({ sessionId: 'manual', workDir: realPath })
    expect(bridge.getSessionId(CHAT_ID)).toBe('manual')
    expect(notices.at(-1)).toContain('已新建会话')
  })

  it('gives /new priority when the stale rebuild finishes creating first', async () => {
    const { runtime, bridge, sessionStore, httpClient, notices } = createRuntime()
    await inbound(runtime, 'original')
    const project = path.join(tmpDir, 'manual')
    httpClient.projects = [{ projectName: 'manual', realPath: project }]
    const auto = Promise.withResolvers<string>()
    const manual = Promise.withResolvers<string>()
    const both = Promise.withResolvers<void>()
    const rebuilding = Promise.withResolvers<void>()
    httpClient.createSession = workDir => {
      if (workDir === project) {
        both.resolve()
        return manual.promise
      }
      rebuilding.resolve()
      return auto.promise
    }
    const error = runtime.handleServerMessage(CHAT_ID, { type: 'error', message: 'Invalid signature in thinking block' })
    await rebuilding.promise
    const starting = inbound(runtime, '/new manual')
    try {
      await both.promise
      auto.resolve('auto')
      await error
      expect(sessionStore.get(CHAT_ID)).toBeNull()
    } finally {
      auto.resolve('auto')
      manual.resolve('manual')
      await Promise.all([error, starting])
    }
    expect(sessionStore.get(CHAT_ID)).toMatchObject({ sessionId: 'manual', workDir: project })
    expect(bridge.getSessionId(CHAT_ID)).toBe('manual')
    expect(bridge.sent.map(item => item.content)).toEqual(['original'])
    expect(notices.at(-1)).toContain('已新建会话')
  })

  it('gives /new priority while an automatic rebuild is opening its socket', async () => {
    const { runtime, bridge, sessionStore, httpClient, notices } = createRuntime()
    await inbound(runtime, 'original')
    const opening = Promise.withResolvers<void>()
    const release = Promise.withResolvers<boolean>()
    spyOn(bridge, 'waitForOpen').mockImplementationOnce(() => {
      opening.resolve()
      return release.promise
    })
    const manual = Promise.withResolvers<string>()
    const creating = Promise.withResolvers<void>()
    const rebuild = runtime.handleServerMessage(CHAT_ID, { type: 'error', message: 'Invalid signature in thinking block' })
    await opening.promise
    httpClient.createSession = () => {
      creating.resolve()
      return manual.promise
    }
    const starting = inbound(runtime, '/new')
    try {
      await creating.promise
      release.resolve(true)
      await rebuild
      expect(sessionStore.get(CHAT_ID)).toBeNull()
    } finally {
      release.resolve(true)
      manual.resolve('manual')
      await Promise.all([rebuild, starting])
    }
    expect(sessionStore.get(CHAT_ID)?.sessionId).toBe('manual')
    expect(bridge.getSessionId(CHAT_ID)).toBe('manual')
    expect(notices.at(-1)).toContain('已新建会话')
    expect(bridge.sent.map(item => item.content)).toEqual(['original'])
  })

  it('rebuilds the session when the server reports a stale thinking signature', async () => {
    const { runtime, httpClient, notices } = createRuntime()

    await inbound(runtime, 'hello')
    expect(httpClient.createdSessions).toHaveLength(1)

    await runtime.handleServerMessage(CHAT_ID, {
      type: 'error',
      message: 'Invalid `signature` field for `thinking` block',
    })

    expect(httpClient.createdSessions).toHaveLength(2)
    expect(notices.join('\n')).toContain('已重建会话')
  })

  it('reports an ordinary error without recreating the session', async () => {
    const { runtime, httpClient, notices } = createRuntime()

    await inbound(runtime, 'hello')
    await runtime.handleServerMessage(CHAT_ID, { type: 'error', message: 'boom' })

    expect(httpClient.createdSessions).toHaveLength(1)
    expect(notices.join('\n')).toContain('boom')
  })

  it('forwards the built-in Agent resume error to the original thread without retrying or replacing the session', async () => {
    const { runtime, port, bridge, httpClient, sessionStore, busy } = createRuntime()
    httpClient.existingSessions.add('desktop-history')
    sessionStore.set(CHAT_ID, 'desktop-history', tmpDir)
    const notices: Array<[string, string | undefined, string]> = []
    port.sendNotice = async (chatId, text) => { notices.push([chatId, currentReplyAnchor(), text]) }
    const send = spyOn(bridge, 'sendUserMessage')
    try {
      await runtime.handleInbound({
        chatId: CHAT_ID, userId: USER_ID, displayName: 'Tester',
        text: 'continue', dedupKey: 'msg-1', replyAnchor: 'thread-1',
      })
      expect(send).toHaveBeenCalledWith(CHAT_ID, 'continue', undefined, expect.any(String), 'thread-1')
      const receive = bridge.handlers.get(CHAT_ID)!
      const message = `Resume ${ECHOFLOW_PRODUCT_NAME} built-in Agent on the desktop before sending a message`
      await receive({ type: 'error', code: 'CONFLICT', retryable: true, replyAnchor: 'thread-1', message })
      await receive({ type: 'status', state: 'idle' })
      expect(notices).toEqual([[CHAT_ID, 'thread-1', `错误: ${message}`]])
      expect(busy.at(-1)).toBe(false)
      expect(send).toHaveBeenCalledTimes(1)
      expect(httpClient.createdSessions).toEqual([])
      expect(bridge.getSessionId(CHAT_ID)).toBe('desktop-history')
      expect(sessionStore.get(CHAT_ID)?.sessionId).toBe('desktop-history')
    } finally {
      send.mockRestore()
    }
  })

  it('drives the busy indicator in both directions', async () => {
    const { runtime, busy } = createRuntime()

    await runtime.handleServerMessage(CHAT_ID, { type: 'status', state: 'thinking' })
    await runtime.handleServerMessage(CHAT_ID, { type: 'message_complete' })

    expect(busy).toContain(true)
    expect(busy[busy.length - 1]).toBe(false)
  })

  it('uploads an image referenced in the stream and skips one outside the work dir', async () => {
    const workDir = fs.realpathSync(tmpDir)
    const insidePath = path.join(workDir, 'inside.png')
    // 1×1 transparent PNG.
    fs.writeFileSync(
      insidePath,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
        'base64',
      ),
    )
    const { runtime, port, images, responses } = createRuntime({ workDir })
    let release!: () => void
    const upload = new Promise<void>(resolve => { release = resolve })
    const send = port.sendImage!
    port.sendImage = async (...args) => { await upload; await send(...args) }
    const dispatch = spyOn(runtime as any, 'dispatchOutboundImage')
    try {
      await inbound(runtime, 'draw me something')
      await runtime.handleServerMessage(CHAT_ID, {
        type: 'content_delta',
        text: `![inside](${insidePath}) ![outside](/etc/hosts)`,
      })
      await runtime.handleServerMessage(CHAT_ID, { type: 'message_complete' })
      // Completing the text stream must not wait for the image transport.
      expect(responses[0]?.finished).toBe(1)
      expect(images).toEqual([])
      expect(dispatch).toHaveBeenCalledTimes(2)
    } finally {
      release()
      await Promise.all(dispatch.mock.results.map(result => result.value))
      dispatch.mockRestore()
    }
    expect(images).toEqual([{ mime: 'image/png', alt: 'inside' }])
  })
})

describe('ImChatRuntime project selection', () => {
  it('points to the desktop IM settings when neither projects nor a default directory exist', async () => {
    const { runtime, notices } = createRuntime({ workDir: '' })
    await inbound(runtime, '/projects')
    expect(notices.at(-1)).toContain('EchoFlow AgentMates 设置 → IM 接入中配置默认工作目录')
    expect(notices.at(-1)).toContain('/new <项目绝对路径>')
  })

  it('opens the picker when no default work dir is configured, then binds the reply', async () => {
    const { runtime, httpClient, notices } = createRuntime({ workDir: '' })
    httpClient.projects = [{ projectName: 'demo', realPath: tmpDir, branch: 'main' }]

    await inbound(runtime, 'hello')
    expect(notices.join('\n')).toContain('选择项目')
    expect(httpClient.createdSessions).toHaveLength(0)

    await inbound(runtime, 'demo')
    expect(httpClient.createdSessions).toEqual([tmpDir])
  })
})

describe('ImChatRuntime abandoning a live turn', () => {
  // `finish()` is the only way a platform closes its presentation: a WeCom
  // bubble stays "generating" forever without it, and a QQ StreamSession keeps
  // a live timer that can fire into a stream nobody is reading.
  it.each([
    ['/new', '/new'],
    ['/clear', '/clear'],
  ])('closes the in-flight response when %s arrives mid-stream', async (_label, command) => {
    const { runtime, responses } = createRuntime()

    await inbound(runtime, 'do something slow')
    await runtime.handleServerMessage(CHAT_ID, { type: 'content_delta', text: 'working on it' })
    expect(responses).toHaveLength(1)
    expect(responses[0]!.finished).toBe(0)

    await inbound(runtime, command)

    expect(responses[0]!.finished).toBe(1)
  })

  it('closes the in-flight response when a stale session is rebuilt', async () => {
    const { runtime, responses } = createRuntime()

    await inbound(runtime, 'hello')
    await runtime.handleServerMessage(CHAT_ID, { type: 'content_delta', text: 'partial' })
    await runtime.handleServerMessage(CHAT_ID, {
      type: 'error',
      message: 'Invalid `signature` field for `thinking` block',
    })

    expect(responses[0]!.finished).toBe(1)
  })

  it('never finishes the same response twice', async () => {
    const { runtime, responses } = createRuntime()

    await inbound(runtime, 'hello')
    await runtime.handleServerMessage(CHAT_ID, { type: 'content_delta', text: 'done' })
    await runtime.handleServerMessage(CHAT_ID, { type: 'message_complete' })
    await inbound(runtime, '/new')

    expect(responses).toHaveLength(1)
    expect(responses[0]!.finished).toBe(1)
  })
})

describe('ImChatRuntime attachment authorization', () => {
  // Downloading before the pairing gate lets a stranger make the adapter fetch
  // bytes and write them under <data-root>/im-downloads — and on Slack that
  // fetch carries the bot token.
  it('does not download attachments for an unpaired sender', async () => {
    writeAdapterConfig({ wecom: { pairedUsers: [], allowedUsers: [] } })
    const { runtime, notices } = createRuntime()
    let loads = 0

    await inbound(runtime, 'look at this', {
      hasAttachments: true,
      loadAttachments: async () => {
        loads += 1
        return []
      },
    })

    expect(loads).toBe(0)
    expect(notices[0]).toContain('未授权')
  })

  it('does not download attachments for a replayed message', async () => {
    const { runtime } = createRuntime()
    let loads = 0
    const loadAttachments = async () => {
      loads += 1
      return []
    }

    await inbound(runtime, 'first', { dedupKey: 'm1', hasAttachments: true, loadAttachments })
    await inbound(runtime, 'first', { dedupKey: 'm1', hasAttachments: true, loadAttachments })

    expect(loads).toBe(1)
  })

  it('holds an input revoked during attachment download and releases its lease', async () => {
    const { runtime, bridge, httpClient } = createRuntime()
    let downloaded = false
    await inbound(runtime, 'original', {
      loadAttachments: async () => {
        downloaded = true
        writeAdapterConfig({ wecom: { pairedUsers: [] } })
        return [{ type: 'image', data: 'YQ==', mimeType: 'image/png' }]
      },
    })
    expect(downloaded).toBe(true)
    expect(bridge.sent).toEqual([])
    expect(httpClient.releasedLeases).toEqual(httpClient.acquiredLeases)
    expect(runtime.getRuntimeState(CHAT_ID).state).toBe('idle')
  })

  it('downloads once the sender is authorized and forwards the result', async () => {
    const { runtime, bridge } = createRuntime()

    await inbound(runtime, 'look at this', {
      hasAttachments: true,
      loadAttachments: async () => [
        { type: 'image', name: 'a.png', data: 'AAAA', mimeType: 'image/png' },
      ],
    })

    expect(bridge.sent).toHaveLength(1)
    expect(bridge.sent[0]!.attachments).toEqual([
      { type: 'image', name: 'a.png', data: 'AAAA', mimeType: 'image/png' },
    ])
  })

  // Command routing only applies to attachment-free messages. Both directions
  // matter: a bare command must not reach the agent, and text that merely
  // looks like a command must not swallow the file sent with it.
  it('routes a bare command without touching the attachment path', async () => {
    const { runtime, bridge, notices } = createRuntime()

    await inbound(runtime, '/status')

    expect(bridge.sent).toHaveLength(0)
    expect(notices[0]).toContain('当前没有活动会话')
  })

  it('forwards a command-looking caption sent with a file instead of running it', async () => {
    const { runtime, bridge, notices } = createRuntime()

    await inbound(runtime, '/status', {
      hasAttachments: true,
      loadAttachments: async () => [
        { type: 'image', name: 'a.png', data: 'AAAA', mimeType: 'image/png' },
      ],
    })

    expect(bridge.sent.map((item) => item.content)).toEqual(['/status'])
    expect(notices.join('\n')).not.toContain('当前没有活动会话')
  })

  it.each(['delivered', 'rejected'])('keeps a /clear caption out of server command routing for a %s attachment', async outcome => {
    const { runtime, bridge } = createRuntime()
    await inbound(runtime, ' /clear ', {
      hasAttachments: true,
      loadAttachments: async () => outcome === 'delivered'
        ? [{ type: 'image', name: 'a.png', data: 'AAAA', mimeType: 'image/png' }]
        : [],
    })
    expect(bridge.sent).toHaveLength(1)
    expect(bridge.sent[0]!.content).toContain('/clear')
    expect(bridge.sent[0]!.content.trim().startsWith('/')).toBe(false)
    expect(bridge.sent[0]!.attachments?.length ?? 0).toBe(outcome === 'delivered' ? 1 : 0)
  })

  it('runs the download inside the per-chat queue, so order is preserved', async () => {
    const { runtime, bridge } = createRuntime()

    const slow = inbound(runtime, 'with attachment', {
      dedupKey: 'slow',
      hasAttachments: true,
      loadAttachments: async () => {
        await new Promise((resolve) => setTimeout(resolve, 30))
        return []
      },
    })
    const fast = inbound(runtime, 'plain text', { dedupKey: 'fast' })
    await Promise.all([slow, fast])

    expect(bridge.sent.map((item) => item.content)).toEqual(['with attachment', 'plain text'])
  })
})

describe('ImChatRuntime historical sessions', () => {
  it('keeps unowned legacy data until an explicit selection and resumes only the selected account', async () => {
    const file = path.join(tmpDir, 'adapter-sessions.json')
    const old = { sessionId: 'desktop-history', workDir: tmpDir, updatedAt: 1, extra: 'keep' }
    const raw = JSON.stringify({ [CHAT_ID]: old })
    fs.writeFileSync(file, raw)
    const { runtime, httpClient, bridge, notices } = createRuntime({ accountId: 'bot' })
    addHistory(httpClient)
    await inbound(runtime, 'unconfirmed')
    expect(bridge.sent).toEqual([])
    expect(bridge.getSessionId(CHAT_ID)).toBeNull()
    expect(httpClient.createdSessions).toEqual([])
    expect(notices.at(-1)).toContain('/sessions')
    expect(fs.readFileSync(file, 'utf8')).toBe(raw)
    await inbound(runtime, '/sessions demo')
    await inbound(runtime, '/resume 1')
    expect(bridge.getSessionId(CHAT_ID)).toBe(old.sessionId)
    expect(bridge.sent).toEqual([])
    const restarted = createRuntime({ accountId: 'bot' })
    restarted.httpClient.existingSessions.add(old.sessionId)
    await inbound(restarted.runtime, 'confirmed')
    expect(restarted.bridge.getSessionId(CHAT_ID)).toBe(old.sessionId)
    expect(restarted.bridge.sent.map(message => message.content)).toEqual(['confirmed'])
    const other = createRuntime({ accountId: 'other-bot' })
    await inbound(other.runtime, '/new')
    expect(other.sessionStore.get(CHAT_ID)?.sessionId).not.toBe(old.sessionId)
    expect(restarted.sessionStore.get(CHAT_ID)?.sessionId).toBe(old.sessionId)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))[CHAT_ID]).toEqual(old)
  })

  function addHistory(httpClient: FakeHttpClient) {
    httpClient.existingSessions.add('desktop-history')
    httpClient.sessions = [{
      id: 'desktop-history', title: 'Continue desktop work', createdAt: '2026-08-01',
      modifiedAt: '2026-08-31', messageCount: 5, projectPath: 'encoded',
      workDir: tmpDir, workDirExists: true,
    }]
    httpClient.projects = [{ projectName: 'demo', realPath: tmpDir }]
  }

  it.each(['finish', 'notice', 'same ID', 'create', 'create failure', 'open'])('keeps /resume when a stale rebuild is waiting for %s', async stage => {
    const { runtime, httpClient, bridge, sessionStore, port, responses, notices } = createRuntime()
    addHistory(httpClient)
    await inbound(runtime, 'original')
    const target = stage === 'same ID' ? bridge.getSessionId(CHAT_ID)! : 'desktop-history'
    httpClient.sessions[0]!.id = target
    await runtime.handleServerMessage(CHAT_ID, { type: 'content_delta', text: 'partial' })
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const pause = async () => {
      entered.resolve()
      await release.promise
    }
    if (stage === 'finish') spyOn(responses[0]!, 'finish').mockImplementationOnce(pause)
    if (stage === 'notice' || stage === 'same ID') spyOn(port, 'sendNotice').mockImplementationOnce(pause)
    if (stage === 'create' || stage === 'create failure') spyOn(httpClient, 'createSession').mockImplementationOnce(async () => {
      await pause()
      if (stage === 'create failure') throw new Error('late create failed')
      return 'late-session'
    })
    if (stage === 'open') spyOn(bridge, 'waitForOpen').mockImplementationOnce(async () => {
      await pause()
      return false
    })
    const error = runtime.handleServerMessage(CHAT_ID, { type: 'error', message: 'Invalid signature in thinking block' })
    try {
      await entered.promise
      await inbound(runtime, '/sessions demo')
      await inbound(runtime, '/resume 1')
      expect(sessionStore.get(CHAT_ID)?.sessionId).toBe(target)
      const owner = bridge.getSessionSignal(CHAT_ID)
      await runtime.handleServerMessage(CHAT_ID, { type: 'status', state: 'thinking' })
      const before = notices.length
      release.resolve()
      await error
      expect(sessionStore.get(CHAT_ID)?.sessionId).toBe(target)
      expect(bridge.getSessionId(CHAT_ID)).toBe(target)
      expect(bridge.getSessionSignal(CHAT_ID)).toBe(owner)
      expect(runtime.getRuntimeState(CHAT_ID).state).toBe('thinking')
      expect(notices).toHaveLength(before)
      expect(bridge.sent.map(item => item.content)).toEqual(['original'])
    } finally {
      release.resolve()
      await error
    }
  })

  it('pins a history selection to its binding even if the same session and directory are selected again', async () => {
    const { runtime, bridge, sessionStore, httpClient, notices } = createRuntime()
    addHistory(httpClient)
    await inbound(runtime, '/sessions demo')
    await inbound(runtime, '/resume 1')
    expect(bridge.getSessionId(CHAT_ID)).toBe('desktop-history')
    reselect(sessionStore)
    await inbound(runtime, 'hold')
    expect(bridge.sent).toEqual([])
    expect(notices.at(-1)).toContain('绑定已变更')
  })

  it('continues a desktop session through the real command pipeline and forwards the next message to that ID', async () => {
    const { runtime, httpClient, bridge, sessionStore, notices } = createRuntime()
    addHistory(httpClient)
    await inbound(runtime, '/sessions demo')
    expect(notices.at(-1)).toContain('Continue desktop work')
    expect(bridge.sent).toEqual([])
    await inbound(runtime, '/resume 1')
    expect(sessionStore.get(CHAT_ID)?.sessionId).toBe('desktop-history')
    await inbound(runtime, '接着完成刚才的任务')
    expect(bridge.getSessionId(CHAT_ID)).toBe('desktop-history')
    expect(bridge.sent).toEqual([{ content: '接着完成刚才的任务', attachments: undefined }])
    expect(httpClient.createdSessions).toEqual([])
  })

  it('refuses switching between sending a prompt and the first server status, then allows it after idle', async () => {
    const { runtime, httpClient, bridge, sessionStore, notices } = createRuntime()
    addHistory(httpClient)
    await inbound(runtime, 'start')
    const original = sessionStore.get(CHAT_ID)?.sessionId
    await inbound(runtime, '/sessions')
    await inbound(runtime, '/resume 1')
    expect(notices.at(-1)).toContain('正在运行')
    expect(sessionStore.get(CHAT_ID)?.sessionId).toBe(original)
    await runtime.handleServerMessage(CHAT_ID, { type: 'status', state: 'idle' })
    await inbound(runtime, '/resume 1')
    expect(bridge.getSessionId(CHAT_ID)).toBe('desktop-history')
  })

  it('recognizes a running desktop turn from the initial connection snapshot', async () => {
    const { runtime, httpClient, sessionStore, notices } = createRuntime()
    addHistory(httpClient)
    await inbound(runtime, '/sessions demo')
    await inbound(runtime, '/resume 1')
    await runtime.handleServerMessage(CHAT_ID, { type: 'permission_requests_snapshot', turnActive: true })
    expect(runtime.getRuntimeState(CHAT_ID).state).toBe('thinking')
    await inbound(runtime, '/sessions')
    await inbound(runtime, '/resume 1')
    expect(notices.at(-1)).toContain('正在运行')
    expect(sessionStore.get(CHAT_ID)?.sessionId).toBe('desktop-history')
    await runtime.handleServerMessage(CHAT_ID, { type: 'permission_request', requestId: 'pending', toolName: 'Bash', input: {} })
    await runtime.handleServerMessage(CHAT_ID, { type: 'permission_requests_snapshot', turnActive: true })
    expect(runtime.getRuntimeState(CHAT_ID).state).toBe('permission_pending')
  })

  it('allows another history selection after a replayed permission is resolved on Desktop', async () => {
    const { runtime, httpClient, notices } = createRuntime()
    addHistory(httpClient)
    await inbound(runtime, '/sessions demo')
    await inbound(runtime, '/resume 1')
    await runtime.handleServerMessage(CHAT_ID, { type: 'permission_request', requestId: 'desktop-request', toolName: 'Bash', input: {} })
    await runtime.handleServerMessage(CHAT_ID, { type: 'permission_requests_snapshot', toolRequestIds: ['desktop-request'], turnActive: true })
    await runtime.handleServerMessage(CHAT_ID, { type: 'permission_resolved', requestId: 'desktop-request', permissionType: 'tool', allowed: true })
    await runtime.handleServerMessage(CHAT_ID, { type: 'status', state: 'idle' })
    expect(runtime.getRuntimeState(CHAT_ID).pendingPermissionCount).toBe(0)
    await inbound(runtime, '/sessions')
    await inbound(runtime, '/resume 1')
    expect(notices.at(-1)).toContain('已恢复会话')
  })

  it('keeps permission answers ahead of session numbers and cancels the picker for project switching', async () => {
    const { runtime, httpClient, bridge, sessionStore } = createRuntime()
    addHistory(httpClient)
    await inbound(runtime, '/sessions demo')
    await runtime.handleServerMessage(CHAT_ID, { type: 'permission_request', requestId: 'req-1', toolName: 'Bash', input: {} })
    await inbound(runtime, '1')
    expect(bridge.permissionResponses).toHaveLength(1)
    expect(sessionStore.get(CHAT_ID)).toBeNull()
    await inbound(runtime, '/projects')
    await inbound(runtime, '/resume 1')
    expect(sessionStore.get(CHAT_ID)).toBeNull()
  })

  it('authorizes history commands and does not interpret attachment captions as commands', async () => {
    const { runtime, httpClient, notices, bridge } = createRuntime()
    addHistory(httpClient)
    await inbound(runtime, '/sessions demo', { userId: 'stranger' })
    expect(notices.at(-1)).toContain('未授权')
    await inbound(runtime, '/sessions demo', { hasAttachments: true, loadAttachments: async () => [] })
    expect(bridge.sent.at(-1)?.content).toBe('/sessions demo')
  })
})
