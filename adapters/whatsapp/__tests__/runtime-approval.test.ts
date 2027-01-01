import { expect, mock, spyOn, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as sockets from 'ws'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import type { WhatsAppSocket } from '../session.js'
import { enqueue } from '../../common/chat-queue.js'
import { AdapterHttpClient } from '../../common/http-client.js'
import { SessionStore } from '../../common/session-store.js'

type Runtime = typeof import('../runtime.js')
const chat = '101@s.whatsapp.net'

function createSocket() {
  return {
    user: { id: '123:1@s.whatsapp.net' },
    sendMessage: mock(async (_jid: string, _message: { text?: string; image?: Buffer; caption?: string }) => {}),
    readMessages: async () => {}, sendPresenceUpdate: async () => {},
  }
}

async function withRuntime(run: (runtime: Runtime, socket: ReturnType<typeof createSocket>, root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'whatsapp-approval-'))
  const auth = join(root, 'whatsapp-auth', 'default')
  const env = createSandboxedTestEnvironment(root, {
    CLAUDE_CONFIG_DIR: root, WHATSAPP_AUTH_DIR: auth, ECHOFLOW_LOCAL_ACCESS_TOKEN: '', ADAPTER_SERVER_URL: 'ws://127.0.0.1:1',
  })
  const saved = new Map(Object.keys(env).map(key => [key, process.env[key]]))
  let runtime: Runtime | undefined
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: RequestInfo | URL) => {
    if (String(input) !== 'http://127.0.0.1:1/api/sessions/power-activity-lease') throw Error('Unexpected fixture request')
    return Response.json({ ok: true })
  }, { preconnect: () => { throw Error('Unexpected fixture connection') } }))
  try {
    Object.assign(process.env, env)
    await mkdir(auth, { recursive: true })
    await writeFile(join(auth, 'creds.json'), JSON.stringify({ registered: true, me: { id: 'fixture' } }))
    await writeFile(join(root, 'adapters.json'), JSON.stringify({ whatsapp: { allowedUsers: [chat] } }))
    runtime = await import(`../runtime.ts?fixture=${encodeURIComponent(root)}`) as Runtime
    const socket = createSocket()
    runtime.useWhatsAppSocket(socket as unknown as WhatsAppSocket)
    await run(runtime, socket, root)
  } finally {
    runtime?.bridge.destroy()
    runtime?.dedup.destroy()
    fetch.mockRestore()
    for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    await rm(root, { recursive: true, force: true })
  }
}

test('WhatsApp uses the connected account across device changes and rejects a live account switch', async () => {
  await withRuntime(async (runtime, socket, root) => {
    runtime.sessionStore.set(chat, 'original', root)
    const file = join(root, 'adapter-sessions.json')
    const original = new SessionStore(file, { platform: 'whatsapp', accountId: '123@s.whatsapp.net' })
    expect(original.get(chat)?.sessionId).toBe('original')
    socket.user.id = '123:2@s.whatsapp.net'
    expect(runtime.sessionStore.get(chat)?.sessionId).toBe('original')
    socket.user.id = '999:1@s.whatsapp.net'
    expect(() => runtime.sessionStore.delete(chat)).toThrow()
    expect(original.get(chat)?.sessionId).toBe('original')
  })
})

test('WhatsApp retires pending replies, approvals and bridge handlers on account replacement', async () => {
  await withRuntime(async (runtime, socket, root) => {
    runtime.sessionStore.set(chat, 'original', root)
    runtime.bridge.onServerMessage(chat, () => {})
    await runtime.handleServerMessage(chat, { type: 'permission_request', requestId: 'question', toolName: 'Read', input: {} })
    await runtime.handleServerMessage(chat, { type: 'content_delta', text: 'private reply' })
    expect(runtime.getRuntimeState(chat).pendingPermissionCount).toBe(1)
    const replacement = createSocket()
    replacement.user.id = '999:1@s.whatsapp.net'
    runtime.useWhatsAppSocket(replacement as unknown as WhatsAppSocket)
    const decision = spyOn(runtime.bridge, 'sendPermissionResponse').mockReturnValue(true)
    await runtime.handleServerMessage(chat, { type: 'message_complete' })
    await runtime.handleServerMessage(chat, { type: 'error', message: 'late error' })
    await runtime.routeUserMessage(chat, chat, 'Fixture', '/allow question', [])
    expect(replacement.sendMessage).not.toHaveBeenCalled()
    expect(decision).not.toHaveBeenCalled()
    expect(runtime.bridge.hasSession(chat)).toBe(false)
    expect(runtime.getRuntimeState(chat).pendingPermissionCount).toBe(0)
    expect(socket.sendMessage).toHaveBeenCalledTimes(1)
    expect(() => runtime.sessionStore.get(chat)).toThrow()
    const original = new SessionStore(join(root, 'adapter-sessions.json'), { platform: 'whatsapp', accountId: '123@s.whatsapp.net' })
    expect(original.get(chat)?.sessionId).toBe('original')
  })
})

test('WhatsApp retires the old socket when the same JID is linked in a new directory', async () => {
  await withRuntime(async (runtime, socket, root) => {
    runtime.sessionStore.set(chat, 'original', root)
    runtime.bridge.onServerMessage(chat, () => {})
    const auth = join(root, 'whatsapp-auth', 'default')
    await rename(auth, join(root, 'whatsapp-auth', '.backup-previous'))
    await mkdir(auth)
    await writeFile(join(auth, 'creds.json'), JSON.stringify({ me: { id: socket.user.id } }))
    await runtime.routeUserMessage(chat, chat, 'Fixture', '/help', [])
    expect(runtime.bridge.hasSession(chat)).toBe(false)
    expect(socket.sendMessage).not.toHaveBeenCalled()
    expect(() => runtime.sessionStore.get(chat)).toThrow()
  })
})

test('WhatsApp stops sending further chunks if its live account changes during a send', async () => {
  await withRuntime(async (runtime, socket, root) => {
    runtime.sessionStore.set(chat, 'original', root)
    await runtime.handleServerMessage(chat, { type: 'content_delta', text: 'a'.repeat(4100) })
    socket.sendMessage.mockImplementationOnce(async () => { socket.user.id = '999:1@s.whatsapp.net' })
    await runtime.handleServerMessage(chat, { type: 'message_complete' })
    expect(socket.sendMessage).toHaveBeenCalledTimes(1)
  })
})

test('WhatsApp keeps the pending reply on a new device of the same account', async () => {
  await withRuntime(async (runtime, socket, root) => {
    runtime.sessionStore.set(chat, 'original', root)
    await runtime.handleServerMessage(chat, { type: 'content_delta', text: 'pending' })
    const replacement = createSocket()
    replacement.user.id = '123:2@s.whatsapp.net'
    runtime.useWhatsAppSocket(replacement as unknown as WhatsAppSocket)
    await runtime.handleServerMessage(chat, { type: 'message_complete' })
    expect(replacement.sendMessage.mock.calls).toEqual([[chat, { text: 'pending' }]])
    expect(socket.sendMessage).not.toHaveBeenCalled()
  })
})

test('WhatsApp reports an unreadable binding once per message and never sends the caption alone', async () => {
  await withRuntime(async (runtime, socket, root) => {
    await writeFile(join(root, 'adapter-sessions.json'), '{"old":')
    const send = spyOn(runtime.bridge, 'sendUserMessage').mockReturnValue(true)
    await runtime.handleIncomingMessage({ key: { id: 'text', remoteJid: chat }, message: { conversation: 'hello' } })
    await runtime.handleIncomingMessage({
      key: { id: 'media', remoteJid: chat }, message: { imageMessage: { caption: 'with image' } },
    })
    expect(send).not.toHaveBeenCalled()
    expect(socket.sendMessage.mock.calls.map(([, msg]) => msg.text)).toEqual([
      expect.stringContaining('无法读取会话绑定'), expect.stringContaining('无法读取会话绑定'),
    ])
  })
})

test.each(['允许一次', '2', '/always approval', '/deny approval'])(
  'WhatsApp never applies queued %s to a replacement approval with the same request ID', async text => {
    await withRuntime(async (runtime, socket) => {
      const decision = spyOn(runtime.bridge, 'sendPermissionResponse').mockReturnValue(true)
      const reply = (id: string, conversation: string) => runtime.handleIncomingMessage({
        key: { id, remoteJid: chat }, message: { conversation },
      })
      const request = { type: 'permission_request', requestId: 'approval', toolName: 'Read', input: {} }
      await runtime.handleServerMessage(chat, { ...request, requestInstanceId: 'original' })
      const hold = Promise.withResolvers<void>()
      const previous = enqueue(chat, () => hold.promise)
      const queued = reply('old', text)
      const next = { ...request, requestInstanceId: 'replacement', toolName: 'Write' }
      try {
        await runtime.handleServerMessage(chat, next)
        await runtime.handleServerMessage(chat, { type: 'permission_requests_snapshot', turnActive: true, toolRequestIds: ['approval'] })
        await runtime.handleServerMessage(chat, next)
      } finally {
        hold.resolve()
        await Promise.all([previous, queued])
      }
      expect(decision).not.toHaveBeenCalled()
      expect(socket.sendMessage.mock.calls.map(([, message]) => message.text)).toEqual([
        expect.stringContaining('Read'), expect.stringContaining('Write'), expect.stringContaining('未找到待确认'),
      ])
      expect(runtime.getRuntimeState(chat).pendingPermissionCount).toBe(1)
      await reply('fresh', '/always approval')
      await reply('duplicate', '3')
      expect(decision.mock.calls).toEqual([[chat, 'approval', true, 'always']])
    })
  },
)

test('WhatsApp never interprets a rejected media caption as an approval or command', async () => {
  await withRuntime(async (runtime, socket, root) => {
    runtime.sessionStore.set(chat, 'fixture', root)
    spyOn(runtime.bridge, 'isSessionOpen').mockReturnValue(true)
    const send = spyOn(runtime.bridge, 'sendUserMessage').mockReturnValue(true)
    const decision = spyOn(runtime.bridge, 'sendPermissionResponse').mockReturnValue(true)
    const { WhatsAppMediaService } = await import('../media.js')
    const download = spyOn(WhatsAppMediaService.prototype, 'downloadMessageMedia').mockRejectedValue(Error('fixture'))
    try {
      await runtime.handleServerMessage(chat, { type: 'permission_request', requestId: 'pending', toolName: 'Read', input: {} })
      for (const caption of ['2', '/clear']) {
        await runtime.handleIncomingMessage({
          key: { id: caption, remoteJid: chat }, message: { imageMessage: { caption } },
        })
      }
      expect(download).toHaveBeenCalledTimes(2)
      expect(socket.sendMessage.mock.calls.some(([, msg]) => msg.text?.includes('附件下载失败'))).toBe(true)
      expect(decision).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
      expect(runtime.getRuntimeState(chat).pendingPermissionCount).toBe(1)
    } finally {
      download.mockRestore()
    }
  })
})

test('WhatsApp treats a slash caption on a delivered image as content through the server handoff', async () => {
  await withRuntime(async (runtime, _socket, root) => {
    runtime.sessionStore.set(chat, 'fixture', root)
    spyOn(runtime.bridge, 'isSessionOpen').mockReturnValue(true)
    const send = spyOn(runtime.bridge, 'sendUserMessage').mockReturnValue(true)
    await runtime.routeUserMessage(chat, chat, 'fixture', '/clear', [{ type: 'image', data: 'YQ==', mimeType: 'image/png' }])
    expect(send).toHaveBeenCalledTimes(1)
    const [, text, attachments] = send.mock.calls[0]!
    expect(text.trim().startsWith('/')).toBe(false)
    expect(text).toContain('/clear')
    expect(attachments).toHaveLength(1)
  })
})

test('WhatsApp requires an explicit text message to consume a pairing code', async () => {
  await withRuntime(async (runtime, _socket, root) => {
    const file = join(root, 'adapters.json')
    const pairing = { code: 'ABC234', expiresAt: Date.now() + 60_000, createdAt: Date.now() }
    await writeFile(file, JSON.stringify({ pairing }))
    await runtime.handleIncomingMessage({
      key: { id: 'caption', remoteJid: chat }, message: { imageMessage: { caption: pairing.code } },
    })
    expect(await Bun.file(file).json()).toEqual({ pairing })
    await runtime.handleIncomingMessage({
      key: { id: 'text', remoteJid: chat }, message: { conversation: pairing.code },
    })
    expect((await Bun.file(file).json()).whatsapp.pairedUsers[0].userId).toBe(chat)
  })
})

test('WhatsApp holds an input revoked during a read receipt', async () => {
  await withRuntime(async (runtime, socket, root) => {
    runtime.sessionStore.set(chat, 'fixture', root)
    spyOn(runtime.bridge, 'isSessionOpen').mockReturnValue(true)
    const send = spyOn(runtime.bridge, 'sendUserMessage').mockReturnValue(true)
    const receipt = spyOn(socket, 'readMessages').mockImplementation(() => writeFile(join(root, 'adapters.json'), '{}'))
    await runtime.handleIncomingMessage({ key: { id: 'text', remoteJid: chat }, message: { conversation: 'hold' } })
    expect(receipt).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
  })
})

test('WhatsApp accepts a retried approval once and reconciles it when the chat reconnects', async () => {
  await withRuntime(async (runtime, socket) => {
    const notices = () => socket.sendMessage.mock.calls.map(([jid, message]) => {
      expect(jid).toBe(chat)
      return message.text
    })
    const decision = spyOn(runtime.bridge, 'sendPermissionResponse').mockReturnValueOnce(false).mockReturnValue(true)
    const prompt = { type: 'permission_request', requestId: 'fixture-request', toolName: 'Read', input: { file_path: 'fixture' } }
    await runtime.handleServerMessage(chat, prompt)
    await runtime.handleServerMessage(chat, prompt)
    expect(notices()).toHaveLength(1)
    const reply = (id: string) => runtime.handleIncomingMessage({ key: { id, remoteJid: chat }, message: { conversation: '/allow fixture-request' } })
    await reply('offline')
    await reply('reconnected')
    await reply('duplicate')
    expect(decision.mock.calls).toEqual(Array(2).fill([chat, 'fixture-request', true, undefined]))
    expect(notices().slice(1)).toEqual(['权限响应发送失败，请检查会话状态。', '权限响应已发送，等待服务端确认。', '权限响应正在等待服务端确认，请勿重复提交。'])
    await runtime.handleServerMessage(chat, { type: 'permission_requests_snapshot', turnActive: false, toolRequestIds: [] })
    expect(notices().at(-1)).toContain('fixture-request 已不再等待确认')
    expect(runtime.getRuntimeState(chat)).toMatchObject({ state: 'idle', pendingPermissionCount: 0 })
  })
})

test('WhatsApp drops only the stopped reply when idle arrives without completion', async () => {
  await withRuntime(async (runtime, socket, root) => {
    const other = '202@lid'
    runtime.sessionStore.set(chat, 'fixture', root)
    spyOn(runtime.bridge, 'isSessionOpen').mockReturnValue(true)
    spyOn(runtime.bridge, 'getSessionId').mockReturnValue('fixture')
    spyOn(runtime.bridge, 'getSessionSignal').mockReturnValue(new AbortController().signal)
    spyOn(runtime.bridge, 'getStopTurnId').mockReturnValue('turn')
    const stop = spyOn(runtime.bridge, 'sendStopGeneration').mockReturnValue(true)
    const frame = runtime.handleServerMessage
    await frame(chat, { type: 'status', state: 'thinking' })
    await frame(chat, { type: 'content_delta', text: 'A' })
    await frame(other, { type: 'content_delta', text: 'X' })
    await runtime.handleIncomingMessage({ key: { id: 'stop', remoteJid: chat }, message: { conversation: '/stop' } })
    expect(stop.mock.calls).toEqual([[chat]])
    await frame(chat, { type: 'status', state: 'idle' })
    await frame(chat, { type: 'status', state: 'thinking' })
    await frame(chat, { type: 'content_delta', text: 'B' })
    await frame(chat, { type: 'message_complete' })
    await frame(other, { type: 'content_delta', text: 'Y' })
    await frame(other, { type: 'message_complete' })
    expect(socket.sendMessage.mock.calls).toEqual([
      [chat, { text: '思考中...' }], [chat, { text: '已发送停止信号。' }],
      [chat, { text: '思考中...' }], [chat, { text: 'B' }], [other, { text: 'XY' }],
    ])
  })
})

for (const code of ['RUNTIME_BUSY', 'RUNTIME_GUIDE_UNSUPPORTED']) {
  test(`WhatsApp retains the active reply when an extra message gets ${code}`, async () => {
    await withRuntime(async ({ handleServerMessage: frame, getRuntimeState, sessionStore }, socket, root) => {
      sessionStore.set(chat, 'fixture', root)
      const rejected = { type: 'error', code, message: 'busy' }
      for (const suffix of ['B', '']) {
        await frame(chat, { type: 'status', state: 'streaming', verb: 'writing' })
        await frame(chat, { type: 'content_delta', text: 'A' })
        await frame(chat, rejected)
        if (suffix) await frame(chat, { type: 'content_delta', text: suffix })
        expect(getRuntimeState(chat)).toMatchObject({ state: 'streaming', verb: 'writing' })
        await frame(chat, { type: 'message_complete' })
      }
      expect(socket.sendMessage.mock.calls.map(([, msg]) => msg.text)).toEqual(['错误: busy', 'AB', '错误: busy', 'A'])
      await frame(chat, { type: 'content_delta', text: '![photo](' })
      await frame(chat, rejected)
      await frame(chat, { type: 'content_delta', text: 'data:image/png;base64,AQ==)' })
      await frame(chat, { type: 'message_complete' })
      const images = socket.sendMessage.mock.calls.filter(([, msg]) => msg.image)
      expect(images.map(([, msg]) => msg.caption)).toEqual(['photo'])
    })
  })
}

const failure = { type: 'error', code: 'CLI_ERROR', message: 'interrupted' }
for (const { name, frames, notices } of [
  { name: 'a terminal error', frames: [failure], notices: ['错误: interrupted'] },
  { name: 'an error followed by completion', frames: [failure, { type: 'message_complete' }], notices: ['错误: interrupted'] },
  {
    name: 'a reconnect confirming an idle turn',
    frames: [
      { type: 'connected', sessionId: 'fixture' },
      { type: 'input_turn_snapshot', messageUuids: [] },
      { type: 'permission_requests_snapshot', turnActive: false, toolRequestIds: [] },
    ],
    notices: [],
  },
  {
    name: 'an inactive turn with an independent approval still pending',
    frames: [
      { type: 'permission_requests_snapshot', turnActive: false, toolRequestIds: ['worker'] },
      { type: 'permission_resolved', requestId: 'worker', permissionType: 'tool' },
    ],
    notices: ['权限请求 worker 已不再等待确认。'],
  },
]) {
  test(`WhatsApp discards unfinished text after ${name}`, async () => {
    await withRuntime(async ({ handleServerMessage: frame }, socket) => {
      await frame(chat, { type: 'content_delta', text: 'A' })
      for (const message of frames) await frame(chat, message)
      await frame(chat, { type: 'content_delta', text: 'B' })
      await frame(chat, { type: 'message_complete' })
      expect(socket.sendMessage.mock.calls).toEqual([...notices, 'B'].map(text => [chat, { text }]))
    })
  })
}

test('WhatsApp keeps one reply across an active reconnect and approval feedback', async () => {
  await withRuntime(async ({ handleServerMessage: frame }, socket) => {
    const requestId = 'pending'
    await frame(chat, { type: 'input_turn_start', messageUuids: ['turn'] })
    await frame(chat, { type: 'content_delta', text: 'A' })
    await frame(chat, { type: 'connected', sessionId: 'fixture' })
    await frame(chat, { type: 'input_turn_snapshot', messageUuids: ['turn'] })
    await frame(chat, { type: 'permission_requests_snapshot', turnActive: true, toolRequestIds: [requestId] })
    await frame(chat, { type: 'error', code: 'REJECTED', requestId, permissionType: 'tool', approvalOutcome: 'rejected', message: 'retry' })
    await frame(chat, { type: 'permission_resolved', requestId, permissionType: 'tool' })
    await frame(chat, { type: 'content_start', blockType: 'text' })
    await frame(chat, { type: 'content_delta', text: 'B' })
    await frame(chat, { type: 'message_complete' })
    await frame(chat, { type: 'message_complete' })
    expect(socket.sendMessage.mock.calls).toEqual([
      [chat, { text: 'retry' }], [chat, { text: '权限请求 pending 已不再等待确认。' }], [chat, { text: 'AB' }],
    ])
  })
})

test('WhatsApp never replays text from a failed delivery with the next reply', async () => {
  await withRuntime(async ({ handleServerMessage: frame }, socket) => {
    socket.sendMessage.mockRejectedValueOnce(new Error('offline'))
    await frame(chat, { type: 'content_delta', text: 'A' })
    await expect(frame(chat, { type: 'message_complete' })).rejects.toThrow('offline')
    await frame(chat, { type: 'content_delta', text: 'B' })
    await frame(chat, { type: 'message_complete' })
    expect(socket.sendMessage.mock.calls).toEqual([[chat, { text: 'A' }], [chat, { text: 'B' }]])
  })
})

test('WhatsApp logs the image rejection reason and delivers only the original text', async () => {
  await withRuntime(async ({ handleServerMessage: frame, sessionStore }, socket, root) => {
    sessionStore.set(chat, 'fixture', root)
    const text = 'Preview ![drawing](data:image/svg+xml;base64,PHN2Zy8+)'
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await frame(chat, { type: 'content_delta', text })
      await frame(chat, { type: 'message_complete' })
      expect(warn).toHaveBeenCalledWith('[WhatsApp] Outbound image rejected:', '📎 暂不支持此图片格式(image/svg+xml)')
      expect(socket.sendMessage.mock.calls).toEqual([[chat, { text }]])
    } finally {
      warn.mockRestore()
    }
  })
})

test('WhatsApp completes a split image once across a failed /new', async () => {
  await withRuntime(async (runtime, socket, root) => {
    runtime.sessionStore.set(chat, 'original', root)
    const source = 'data:image/png;base64,AQ=='
    await runtime.handleServerMessage(chat, { type: 'content_delta', text: '![original](' })
    const create = spyOn(AdapterHttpClient.prototype, 'createSession').mockRejectedValueOnce(Error('receipt lost'))
    try {
      await runtime.handleIncomingMessage({ key: { id: 'new', remoteJid: chat }, message: { conversation: '/new' } })
      expect(socket.sendMessage.mock.calls.at(-1)?.[1].text).toContain('receipt lost')
    } finally {
      create.mockRestore()
    }
    await runtime.handleServerMessage(chat, { type: 'content_delta', text: source + ') ![duplicate](' + source + ')' })
    await runtime.handleServerMessage(chat, { type: 'message_complete' })
    const images = socket.sendMessage.mock.calls.filter(([, message]) => message.image)
    expect(images.map(([jid, message]) => [jid, message.caption])).toEqual([[chat, 'original']])
  })
})

test('WhatsApp completes a split reply once after a failed /clear receipt and its idle frame', async () => {
  await withRuntime(async (runtime, socket, root) => {
    runtime.sessionStore.set(chat, 'original', root)
    const peer = new EventEmitter()
    const receive = (frame: object) => peer.emit('message', JSON.stringify(frame))
    const send = mock((raw: string) => {
      const { clearRequestId } = JSON.parse(raw)
      receive({ type: 'error', code: 'SESSION_CLEAR_FAILED', message: 'disk full', clearRequestId })
      receive({ type: 'status', state: 'idle' })
    })
    const ws = sockets as unknown as { default: () => EventEmitter }
    const transport = spyOn(ws, 'default').mockImplementation(() =>
      Object.assign(peer, { readyState: 1, send, close() { peer.emit('close') } }))
    try {
      runtime.bridge.connectSession(chat, 'original')
    } finally {
      transport.mockRestore()
    }
    runtime.bridge.onServerMessage(chat, frame => runtime.handleServerMessage(chat, frame))
    receive({ type: 'connected', sessionId: 'original', clearReceipts: true })
    const first = 'A'.repeat(4000)
    await runtime.handleServerMessage(chat, { type: 'content_delta', text: first })
    await runtime.handleIncomingMessage({ key: { id: 'clear', remoteJid: chat }, message: { conversation: '/clear' } })
    await runtime.handleServerMessage(chat, { type: 'content_delta', text: 'tail' })
    await runtime.handleServerMessage(chat, { type: 'message_complete' })
    expect(send).toHaveBeenCalledTimes(1)
    expect(socket.sendMessage.mock.calls).toEqual([
      [chat, { text: expect.stringContaining('清空失败') }], [chat, { text: first }], [chat, { text: 'tail' }],
    ])
    expect(JSON.parse(send.mock.calls[0]![0])).toMatchObject({
      type: 'user_message', content: '/clear', clearRequestId: expect.any(String),
    })
  })
})

test('WhatsApp assembles and deduplicates images within a reply, including across active reconnects', async () => {
  await withRuntime(async ({ handleServerMessage: frame, sessionStore }, socket, root) => {
    sessionStore.set(chat, 'fixture', root)
    const source = 'data:image/png;base64,AQ=='
    await frame(chat, { type: 'content_delta', text: '![stopped](' })
    await frame(chat, { type: 'status', state: 'idle' })
    await frame(chat, { type: 'content_delta', text: `${source}) ![current](` })
    await frame(chat, { type: 'connected', sessionId: 'fixture' })
    await frame(chat, { type: 'input_turn_snapshot', messageUuids: [] })
    await frame(chat, { type: 'permission_requests_snapshot', turnActive: true, toolRequestIds: [] })
    await frame(chat, { type: 'content_delta', text: `${source}) ![duplicate](${source})` })
    await frame(chat, { type: 'message_complete' })
    await frame(chat, { type: 'content_delta', text: `![next](${source})` })
    await frame(chat, { type: 'message_complete' })
    const images = socket.sendMessage.mock.calls.filter(([, message]) => message.image)
    expect(images.map(([jid, message]) => [jid, message.caption])).toEqual([[chat, 'current'], [chat, 'next']])
  })
})
