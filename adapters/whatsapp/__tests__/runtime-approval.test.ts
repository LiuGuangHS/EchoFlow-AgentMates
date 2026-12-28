import { expect, mock, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import type { WhatsAppSocket } from '../session.js'

type Runtime = typeof import('../runtime.js')
const chat = '101@s.whatsapp.net'

function createSocket() {
  return {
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
