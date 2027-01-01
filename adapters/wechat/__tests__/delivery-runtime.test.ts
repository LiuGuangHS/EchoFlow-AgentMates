import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, readdir, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as sockets from 'ws'
import { enqueue } from '../../common/chat-queue.js'
import { AdapterHttpClient } from '../../common/http-client.js'
import { adapterMigrationLifecycle } from '../../common/migration-lifecycle.js'
import { bindSessionHandler } from '../../common/session-recovery.js'
import { BINDING_CHANGED_NOTICE, SessionStore } from '../../common/session-store.js'
import type { ServerMessage } from '../../common/ws-bridge.js'
import { createDecipheriv, createHash } from 'node:crypto'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { getEchoFlowInternalDir } from '../../../src/utils/echoFlowConfigRoot.js'
import { createBatch, textItems, WechatDeliveryJournal, type WechatDeliveryItem } from '../delivery.js'
import * as outbound from '../outbound.js'
import { makeWav } from '../../../src/server/services/voice/__fixtures__/wav.js'
import * as mediaTools from '../media-tools.js'

const chat = 'fixture-user'
const base = 'https://wechat.fixture.invalid'
const request = { type: 'permission_request', requestId: 'approval', toolName: 'Read', input: { path: 'fixture' } }
const longRequest = { ...request, toolName: 'T'.repeat(3420) }
const snapshot = { type: 'permission_requests_snapshot', toolRequestIds: [request.requestId], turnActive: true }
const originalFetch = globalThis.fetch
const attempts: Array<{ to_user_id: string; client_id: string; context_token?: string; item_list: [{ text_item: { text: string } }] }> = []
const replies: Array<Response | Promise<Response> | Error> = []
const uploads: Buffer[] = []
const uploadRequests: Record<string, unknown>[] = []
let runtime: typeof import('../runtime.js')
let home: string
let savedEnv: Map<string, string | undefined>

function fixtureEnv() {
  return {
    PATH: home,
    HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: home,
    ADAPTER_DEFAULT_PROJECT_DIR: home, ADAPTER_ALLOWED_PROJECT_ROOTS: home, ADAPTER_SERVER_URL: 'ws://fixture.invalid',
    WECHAT_ACCOUNT_ID: 'fixture-account', WECHAT_BOT_TOKEN: 'fixture-token', WECHAT_BASE_URL: base,
    ECHOFLOW_LOCAL_ACCESS_TOKEN: '',
  }
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'wechat-approval-'))
  const env = fixtureEnv()
  savedEnv = new Map(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  await writeFile(join(home, 'adapters.json'), JSON.stringify({ wechat: { allowedUsers: [chat] } }))
  globalThis.fetch = (async (input, init) => {
    const url = String(input)
    if (url.startsWith('https://novac2c.cdn.weixin.qq.com/c2c/download?')) return new Response('movie')
    if (url === 'http://fixture.invalid/api/voice/transcribe') return Response.json({ text: '转写样本' })
    if (url === 'http://fixture.invalid/api/sessions/power-activity-lease') return Response.json({ ok: true })
    if (url === base + '/ilink/bot/getuploadurl') {
      uploadRequests.push(JSON.parse(String(init?.body)))
      return Response.json({ ret: 0, upload_param: 'ticket+/=' })
    }
    if (url.startsWith('https://novac2c.cdn.weixin.qq.com/c2c/upload?')) {
      expect(new URL(url).searchParams.get('encrypted_query_param')).toBe('ticket+/=')
      uploads.push(Buffer.from(init?.body as Uint8Array))
      return new Response(null, { headers: { 'x-encrypted-param': 'uploaded-handle' } })
    }
    if (url !== `${base}/ilink/bot/sendmessage`) throw new Error(`Unexpected fixture request: ${url}`)
    attempts.push(JSON.parse(String(init?.body)).msg)
    const reply = replies.shift()
    if (reply instanceof Error) throw reply
    return reply ?? Response.json({ ret: 0 })
  }) as typeof fetch
  runtime = await import(`../runtime.ts?fixture=${encodeURIComponent(home)}`)
})

afterEach(async () => {
  runtime?.typingController.destroy()
  runtime?.bridge.destroy()
  runtime?.dedup.destroy()
  attempts.length = replies.length = 0
  uploads.length = uploadRequests.length = 0
  globalThis.fetch = originalFetch
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await rm(home, { recursive: true, force: true })
})

async function setContext() {
  await runtime.routeUserMessage({ message_id: 1, from_user_id: chat, context_token: 'fixture-context' })
}

let sequence = 20
async function command(text: string, sender = chat) {
  await runtime.routeUserMessage({ message_id: sequence++, from_user_id: sender, item_list: [{ type: 1, text_item: { text } }] })
  await enqueue(sender, async () => {})
  return attempts.at(-1)?.item_list[0]?.text_item?.text ?? ''
}

async function restart(account = 'fixture-account') {
  runtime.typingController.destroy()
  runtime.bridge.destroy()
  runtime.dedup.destroy()
  process.env.WECHAT_ACCOUNT_ID = account
  runtime = await import(`../runtime.ts?fixture=${encodeURIComponent(home)}-${sequence++}`)
}

it('restores the same WeChat account after restart and isolates another account with the same chat', async () => {
  runtime.sessionStore.set(chat, 'original', home)
  await restart('second-account')
  expect(runtime.sessionStore.get(chat)).toBeNull()
  runtime.sessionStore.set(chat, 'second', home)
  await restart()
  expect(runtime.sessionStore.get(chat)?.sessionId).toBe('original')
  await restart('second-account')
  expect(runtime.sessionStore.get(chat)?.sessionId).toBe('second')
})

it.each([
  [3498, '🙂🙂', [3500, 2]],
  [3499, '🙂🙂𠮷', [3499, 6]],
  [3500, '. tail', [3500, 6]],
] as const)('preserves WeChat text items after a prefix of %i characters', (length, suffix, sizes) => {
  const text = 'a'.repeat(length) + suffix
  const payloads = textItems(text).map(item => item.payload)
  const chunks = payloads.map(payload => {
    if (payload?.kind !== 'text') throw new Error('Expected text payload')
    return payload.text
  })

  expect(chunks.map(chunk => chunk.length)).toEqual([...sizes])
  expect(chunks.map(chunk => Buffer.from(chunk).toString()).join('')).toBe(text)
  expect(textItems(text).map(item => item.payload)).toEqual(payloads)
})

it('preserves approval outcomes through a restart and never replays an uncertain chunk', async () => {
  replies.push(Response.json({ ret: 0 }), Response.json({ ret: 42 }))
  await expect(runtime.handleServerMessage(chat, longRequest)).rejects.toThrow('returned 42')
  await restart()
  await runtime.handleServerMessage(chat, snapshot)
  await runtime.handleServerMessage(chat, longRequest)
  expect(attempts).toHaveLength(3)
  expect(attempts[2]).toEqual(attempts[1])
  await restart()
  await runtime.handleServerMessage(chat, longRequest)
  expect(attempts).toHaveLength(3)
  expect(runtime.getRuntimeState(chat).pendingPermissionCount).toBe(1)
  const another = { ...request, requestId: 'uncertain' }
  replies.push(new Error('disconnected'))
  await expect(runtime.handleServerMessage(chat, another)).rejects.toThrow()
  await restart()
  await runtime.handleServerMessage(chat, another)
  expect(attempts).toHaveLength(4)
})

it.each(['confirmed', 'unknown', 'rejected', 'reviewed'])(
  'isolates a reused WeChat approval ID from the %s receipt for another instance',
  async outcome => {
    runtime.sessionStore.set(chat, 'first', home)
    const original = { ...request, requestInstanceId: 'previous' }
    const replacement = { ...request, requestInstanceId: 'current', toolName: 'Write' }
    if (outcome === 'confirmed') await runtime.handleServerMessage(chat, original)
    else {
      replies.push(outcome === 'rejected' ? Response.json({ ret: 42 }) : Error('lost'))
      await expect(runtime.handleServerMessage(chat, original)).rejects.toThrow()
    }
    const previous = new WechatDeliveryJournal('fixture-account').list(chat, 'first')[0]!
    if (outcome === 'reviewed') {
      expect(await command('/delivery mark ' + previous.id + ' 1 received')).toContain('已收到')
    } else {
      if (outcome !== 'rejected') {
        await restart()
        await runtime.handleServerMessage(chat, original)
      }
      await restart()
      await runtime.handleServerMessage(chat, snapshot)
    }
    await runtime.handleServerMessage(chat, replacement)
    await restart()
    await runtime.handleServerMessage(chat, replacement)
    const notices = attempts.map(item => item.item_list[0].text_item.text).filter(text => text.includes('/allow approval'))
    expect(notices).toEqual([expect.stringContaining('Read'), expect.stringContaining('Write')])
    await command('/retry ' + previous.id)
    expect(approvalRecipients(request.requestId)).toHaveLength(2)
  },
)

it('retains a future receipt file and will not replay an approval on a missing acknowledgement', async () => {
  replies.push(Response.json({ ret: 42 }))
  await expect(runtime.handleServerMessage(chat, request)).rejects.toThrow()
  const directory = join(getEchoFlowInternalDir(), 'wechat-delivery')
  const file = join(directory, (await readdir(directory))[0]!)
  const data = JSON.parse(await readFile(file, 'utf8'))
  expect(data.batches[0].items[0].state).toBe('rejected')
  const future = JSON.stringify({ ...data, version: 99, extra: 'preserved' })
  await writeFile(file, future)
  await restart()
  await expect(runtime.handleServerMessage(chat, request)).rejects.toThrow('投递记录')
  expect(attempts).toHaveLength(1)
  expect(await readFile(file, 'utf8')).toBe(future)
})

it('does not send approval data to a different WeChat account or leave typing running after a failed submission', async () => {
  await runtime.routeUserMessage({ message_id: 61, from_user_id: chat, to_user_id: 'different', item_list: [{ type: 1, text_item: { text: '/help' } }] })
  await enqueue(chat, async () => {})
  expect(attempts).toHaveLength(0)
  runtime.sessionStore.set(chat, 'session', home)
  const open = spyOn(runtime.bridge, 'isSessionOpen').mockReturnValue(true)
  const send = spyOn(runtime.bridge, 'sendUserMessage').mockReturnValue(false)
  const typing = spyOn(runtime.typingController, 'start')
  try {
    await command('hello')
    expect(send).toHaveBeenCalledTimes(1)
    expect(typing).not.toHaveBeenCalled()
  } finally { open.mockRestore(); send.mockRestore(); typing.mockRestore() }
})

it('sends only files in the bound project and never reveals the requested path in errors', async () => {
  runtime.sessionStore.set(chat, 'media-session', home)
  await writeFile(join(home, 'test doc.pdf'), 'contents')
  await symlink(join(home, 'test doc.pdf'), join(home, 'link.pdf'))
  for (const [source, reason] of [['link.pdf', '链接'], ['missing.pdf', '不存在'], ['../other.pdf', '项目'], ['.env', '隐藏']]) {
    expect(await command('/send ' + source)).toContain(reason)
  }
  for (const [filename, limit] of [['large.pdf', 30], ['large.png', 10]] as const) {
    const file = join(home, filename)
    await writeFile(file, '')
    await truncate(file, limit * 1024 * 1024 + 1)
    expect(await command('/send ' + filename)).toContain(`${limit} MB 以内`)
  }
  expect(uploads).toHaveLength(0)
  await command('/send test doc.pdf')
  await waitForTransfer()
  expect(uploads).toHaveLength(1)
  expect(JSON.stringify(attempts)).not.toContain(home)
  expect(await command('/delivery')).toContain('已确认 1')
})

it('aborts a held file upload and does not deliver late bytes after cancellation', async () => {
  runtime.sessionStore.set(chat, 'media-session', home)
  await writeFile(join(home, 'cancel.pdf'), 'contents')
  const transport = globalThis.fetch
  const started = Promise.withResolvers<AbortSignal>()
  const late = Promise.withResolvers<Response>()
  globalThis.fetch = (async (input, init) => {
    if (String(input).includes('/getuploadurl')) {
      started.resolve(init!.signal!)
      return late.promise
    }
    return transport(input, init)
  }) as typeof fetch
  try {
    await command('/send cancel.pdf')
    const signal = await started.promise
    const status = await command('/delivery')
    expect(status).toContain('正在获取上传凭证')
    expect(status).not.toContain('可补发')
    expect(await command('/retry')).toContain('正在发送文件')
    expect(await command('/cancel')).toContain('已停止')
    expect(signal.aborted).toBe(true)
    late.resolve(Response.json({ ret: 0, upload_param: 'late' }))
    await Bun.sleep(20)
    expect(uploads).toHaveLength(0)
    expect(await command('/delivery')).toContain('可补发')
    await restart()
    expect(await command('/delivery')).toContain('已取消')
    await writeFile(join(home, 'cancel.pdf'), 'changed')
    expect(await command('/retry')).toContain('已改变')
    expect(uploads).toHaveLength(0)
  } finally {
    late.resolve(Response.json({ ret: 1 }))
    globalThis.fetch = transport
  }
})

it('isolates an old upload across a binding change and a concurrent send', async () => {
  runtime.sessionStore.set(chat, 'old', home)
  await writeFile(join(home, 'old.pdf'), 'first')
  await writeFile(join(home, 'new.pdf'), 'second')
  const transport = globalThis.fetch
  const pending = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()]
  const signals: AbortSignal[] = []
  globalThis.fetch = (async (input, init) => {
    if (String(input).includes('/c2c/upload?')) {
      const request = pending[signals.length]!
      signals.push(init!.signal!)
      return request.promise
    }
    return transport(input, init)
  }) as typeof fetch
  try {
    await command('/send old.pdf')
    await eventually(() => signals.length === 1)
    const old = await command('/delivery')
    expect(old).toContain('正在上传 5 字节')
    expect(await command('/send new.pdf')).toContain('正在发送文件')
    runtime.clearTransientChatState(chat)
    runtime.sessionStore.set(chat, 'new', home)
    expect(signals[0]?.aborted).toBe(true)
    expect(await command('/delivery')).toContain('暂无')
    await command('/send new.pdf')
    await eventually(() => signals.length === 2)
    pending[0]!.resolve(new Response(null, { headers: { 'x-encrypted-param': 'late' } }))
    await Bun.sleep(10)
    expect(await command('/delivery')).toContain('正在上传 6 字节')
    expect(await command('/delivery ' + old.split('\n')[0]!.split(' ')[1])).toContain('暂无')
    pending[1]!.resolve(new Response(null, { headers: { 'x-encrypted-param': 'fresh' } }))
    await eventually(() => JSON.stringify(attempts).includes('已确认 1'))
    expect(JSON.stringify(attempts)).not.toContain('old.pdf')
    expect(JSON.stringify(attempts)).toContain('new.pdf')
  } finally {
    for (const request of pending) request.resolve(new Response(null, { status: 503 }))
    globalThis.fetch = transport
  }
})

it.skipIf(process.platform === 'win32')('queries and cancels a running transcoder before requesting a ticket', async () => {
  runtime.sessionStore.set(chat, 'media-session', home)
  await writeFile(join(home, 'audio.wav'), 'fixture')
  await executable('ffmpeg', 'echo started > "$PATH/started"\nexec /bin/sleep 3')
  await command('/transcode audio.wav')
  for (let count = 0; count < 100 && !(await readdir(home)).includes('started'); count++) await Bun.sleep(10)
  expect(await readdir(home)).toContain('started')
  expect(await command('/delivery')).toContain('正在转码')
  await command('/cancel')
  expect(await command('/delivery')).toContain('已取消')
  expect(uploadRequests).toHaveLength(0)
})

it('reports upload and receipt stages and locks a cancelled submission', async () => {
  runtime.sessionStore.set(chat, 'media-session', home)
  await writeFile(join(home, 'audio.wav'), 'fixture')
  const transport = globalThis.fetch
  const stage = Promise.withResolvers<Response>()
  const receipt = Promise.withResolvers<Response>()
  let uploading = false
  let submitted = false
  globalThis.fetch = (async (input, init) => {
    if (String(input).includes('/c2c/upload?')) {
      uploading = true
      return stage.promise
    }
    if (String(input).endsWith('/sendmessage') && JSON.parse(String(init?.body)).msg.item_list[0].type !== 1) {
      submitted = true
      return receipt.promise
    }
    return transport(input, init)
  }) as typeof fetch
  try {
    await command('/transcode audio.wav')
    await eventually(() => uploading)
    const status = await command('/channel')
    expect(status).toContain('正在上传 7 字节')
    expect(status).not.toContain('%')
    const id = /微信投递批次 (\S+)/.exec(status)![1]!
    const notices = attempts.map(attempt => attempt.item_list[0].text_item.text)
    expect(notices.find(text => text.includes('准备转码'))).toContain(id)
    expect(notices.find(text => text.includes('准备上传'))).toContain(id)
    await runtime.handleServerMessage(chat, request)
    expect(await command('/delivery')).toContain('正在上传')
    stage.resolve(new Response(null, { headers: { 'x-encrypted-param': 'handle' } }))
    await eventually(() => submitted)
    expect(await command('/delivery ' + id)).toContain('等待投递回执')
    expect(await command('/delivery mark ' + id + ' 1 received')).toContain('等待投递回执')
    expect(await command('/cancel')).toContain(id)
    expect(await command('/delivery mark ' + id + ' 1 missing')).toContain('人工核对：第 1 项未收到')
    receipt.resolve(Response.json({ ret: 0 }))
    expect(await command('/retry ' + id)).toContain('未知 1')
    expect(await command('/delivery ' + id)).toContain('已取消')
    await restart()
    const checked = await command('/delivery ' + id)
    expect(checked).toContain('人工核对：第 1 项未收到')
    expect(checked).toContain('已确认 0')
    expect(checked).toContain('未知 1')
    expect(await command('/delivery pending')).not.toContain(id)
    expect(uploadRequests).toHaveLength(1)
  } finally {
    stage.resolve(new Response(null, { status: 503 }))
    receipt.resolve(Response.json({ ret: 0 }))
    globalThis.fetch = transport
  }
})

it('locks a timed-out submission while the next file completes and a rejection arrives late', async () => {
  runtime.sessionStore.set(chat, 'media-session', home)
  await writeFile(join(home, 'late.pdf'), 'fixture')
  const deadline = new AbortController()
  const timeout = spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
  const receipt = Promise.withResolvers<Response>()
  replies.push(Response.json({ ret: 0 }), receipt.promise)
  try {
    await command('/send late.pdf')
    await eventually(() => attempts.some(item => !item.item_list[0].text_item))
    const id = /微信投递批次 (\S+)/.exec(await command('/delivery'))![1]!
    deadline.abort(new DOMException('expired', 'TimeoutError'))
    await eventually(() => attempts.some(item => item.item_list[0].text_item?.text.includes('超时')))
    expect(attempts.at(-1)?.item_list[0].text_item.text).toContain(id)
    timeout.mockRestore()
    await command('/send late.pdf')
    await waitForTransfer()
    expect(await command('/delivery')).toContain('已确认 1')
    expect(await command('/delivery pending')).toContain(id)
    receipt.resolve(Response.json({ ret: 42 }))
    await restart()
    const status = await command('/retry ' + id + ' 1')
    expect(status).toContain('等待投递回执')
    expect(status).toContain('超时')
    expect(status).toContain('未知 1')
    expect(status).not.toContain('可补发')
    expect(uploadRequests).toHaveLength(2)
  } finally {
    timeout.mockRestore()
    receipt.resolve(Response.json({ ret: 42 }))
  }
})

it('records one manual decision per unknown item without changing platform receipts or the latest batch', async () => {
  runtime.sessionStore.set(chat, 'first', home)
  replies.push(Error('lost'), Error('lost'), Response.json({ ret: 0 }))
  await runtime.handleServerMessage(chat, { type: 'content_delta', text: 'X'.repeat(7100) })
  await runtime.handleServerMessage(chat, { type: 'message_complete' })
  const status = await command('/delivery')
  const id = /微信投递批次 (\S+)/.exec(status)![1]!
  expect(status).toContain('待核对第 1、2 项')
  expect(status).toContain('/delivery mark ' + id)
  await runtime.handleServerMessage(chat, { type: 'content_delta', text: 'next reply' })
  await runtime.handleServerMessage(chat, { type: 'message_complete' })
  const newest = /微信投递批次 (\S+)/.exec(await command('/delivery'))![1]!
  expect(newest).not.toBe(id)
  await restart('another-account')
  expect(await command('/delivery pending')).not.toContain(id)
  expect(await command('/delivery mark ' + id + ' 1 received')).toContain('暂无')
  await restart()
  runtime.sessionStore.set(chat, 'second', home)
  expect(await command('/delivery pending')).not.toContain(id)
  expect(await command('/delivery mark ' + id + ' 1 received')).toContain('暂无')
  runtime.sessionStore.set(chat, 'first', home)
  expect(await command('/delivery pending')).toContain(id)
  for (const suffix of ['0 received', '2.0 received', '1', '2 missing extra', '1 sent', '4 received']) {
    expect(await command('/delivery mark ' + id + ' ' + suffix)).toContain('请发送')
  }
  expect(await command('/delivery mark ' + id + ' 3 received')).toContain('只可核对')
  await Promise.all([
    command('/delivery mark ' + id + ' 1 received'),
    command('/delivery mark ' + id + ' 1 missing'),
  ])
  const partial = await command('/delivery ' + id)
  expect(partial).toContain('人工核对：第 1 项已收到')
  expect(partial).not.toContain('第 1 项未收到')
  expect(partial).toContain('待核对第 2 项')
  expect(await command('/delivery pending')).toContain(id)
  expect(await command('/delivery mark ' + id + ' 2 missing')).toContain('人工核对：第 2 项未收到')
  await restart()
  expect(await command('/delivery')).toContain(newest)
  expect(await command('/delivery pending')).not.toContain(id)
  const checked = await command('/retry ' + id)
  expect(checked).toContain('已确认 1')
  expect(checked).toContain('未知 2')
  expect(checked).toContain('第 1 项已收到')
  expect(checked).toContain('第 2 项未收到')
  expect(checked).not.toContain('可补发')
  expect(attempts.filter(item => item.item_list[0].text_item.text.startsWith('X'))).toHaveLength(3)
})

it('keeps outstanding reviews beyond the history limit and retires settled records', async () => {
  runtime.sessionStore.set(chat, 'first', home)
  const journal = new WechatDeliveryJournal('fixture-account')
  const pending = createBatch('first', [{ clientId: 'old-client', state: 'unknown' }])
  const old = createBatch('first', [{ clientId: 'old-success', state: 'confirmed' }])
  journal.save(chat, pending)
  journal.save(chat, old)
  const addSuccess = () => journal.save(chat, createBatch('first', [{ clientId: String(sequence++), state: 'confirmed' }]))
  for (let count = 0; count < 22; count++) addSuccess()
  await restart()
  expect(await command('/delivery pending')).toContain(pending.id)
  expect(await command('/delivery ' + old.id)).toContain('暂无')
  expect(await command('/delivery mark ' + pending.id + ' 1 received')).toContain('人工核对')
  expect(await command('/delivery ' + pending.id)).toContain('未知 1')
  for (let count = 0; count < 20; count++) addSuccess()
  expect(await command('/delivery ' + pending.id)).toContain('暂无')
})

it('pages pending deliveries in single messages without changing the journal', async () => {
  runtime.sessionStore.set(chat, 'first', home)
  const journal = new WechatDeliveryJournal('fixture-account')
  const batches = Array.from({ length: 101 }, (_, index) =>
    createBatch('first', [{ clientId: String(index), state: 'unknown' }, ...textItems('private')]))
  const file = await deliveryFile()
  await writeFile(file, JSON.stringify({ version: 1, batches: [
    createBatch('first', [{ clientId: 'success', state: 'confirmed' }]),
    ...batches,
    createBatch('second', [{ clientId: 'unrelated', state: 'unknown' }]),
  ] }))
  const before = journal.list(chat, 'first')
  const ids: string[] = []
  for (let page = 1; page <= 11; page++) {
    const reply = await command(page === 1 ? '/delivery pending' : '/delivery pending ' + page)
    expect(attempts).toHaveLength(page)
    expect(reply.length).toBeLessThanOrEqual(3500)
    expect(reply).toContain('第 ' + page + '/11 页')
    expect(reply).toContain('待核对第 1 项')
    expect(reply).toContain('可补发第 2 项')
    expect(reply).not.toContain('private')
    if (page < 11) expect(reply).toContain('/delivery pending ' + (page + 1))
    else expect(reply).not.toContain('/delivery pending 12')
    ids.push(...Array.from(reply.matchAll(/^\/delivery ([\w-]+)/gm), match => match[1]!))
  }
  expect(ids).toEqual(batches.map(batch => batch.id))
  expect(journal.list(chat, 'first')).toEqual(before)
  expect(await command('/help')).toContain('/delivery pending [页码]')
})

it('bounds a pending page even with thousands of items per batch and rejects invalid pages', async () => {
  const journal = new WechatDeliveryJournal('fixture-account')
  const batch = createBatch(null, Array.from({ length: 2000 }, (_, index) => ({
    clientId: String(index), state: 'unknown' as const,
  })))
  journal.save(chat, batch)
  const page = await command('/delivery pending 1')
  expect(attempts).toHaveLength(1)
  expect(page.length).toBeLessThanOrEqual(3500)
  expect(page).toContain('/delivery ' + batch.id)
  expect(page).toContain('2000')
  for (const invalid of ['0', '-1', '01', '1.0', 'next', '1 extra', '9007199254740993', '2']) {
    const response = await command('/delivery pending ' + invalid)
    expect(response).toContain('页码')
    expect(response).toContain('/delivery pending')
    expect(response).not.toContain(batch.id)
  }
})

it.each(['revoked', 'switched'])('stops pending context fallback when access is %s', async change => {
  runtime.sessionStore.set(chat, 'first', home)
  const journal = new WechatDeliveryJournal('fixture-account')
  journal.save(chat, createBatch('first', [{ clientId: 'old', state: 'unknown' }]))
  await setContext()
  const held = Promise.withResolvers<Response>()
  replies.push(held.promise)
  const pending = command('/delivery pending')
  try {
    await eventually(() => attempts.length === 1)
    if (change === 'revoked') await writeFile(join(home, 'adapters.json'), '{}')
    else runtime.sessionStore.set(chat, 'second', home)
  } finally {
    held.resolve(Response.json({ ret: -14 }))
    await pending
  }
  expect(attempts).toHaveLength(1)
  expect(attempts[0]?.context_token).toBe('fixture-context')
})

it('reconciles persisted approvals only with a valid tool snapshot for the restored session', async () => {
  runtime.sessionStore.set(chat, 'first', home)
  const journal = new WechatDeliveryJournal('fixture-account')
  replies.push(Response.json({ ret: 42 }))
  await expect(runtime.handleServerMessage(chat, request)).rejects.toThrow()
  const stale = journal.list(chat, 'first')[0]!
  const live = createBatch('first', [{ clientId: 'locked', state: 'unknown' }], 'live')
  const ordinary = createBatch('first', textItems('reply'))
  const other = createBatch('second', textItems('second'), request.requestId)
  journal.save(chat, live)
  journal.save(chat, ordinary)
  journal.save(chat, other)
  journal.save('another-chat', createBatch('first', textItems('other chat'), request.requestId))
  await restart()
  for (const partial of [
    { type: snapshot.type, turnActive: false },
    { type: snapshot.type, toolRequestIds: [] },
    { ...snapshot, toolRequestIds: [null] },
    { ...snapshot, toolRequestIds: [], computerUseRequestIds: [1] },
  ]) await runtime.handleServerMessage(chat, partial)
  expect(await command('/delivery pending')).toContain(stale.id)
  const active = { ...snapshot, toolRequestIds: ['live'] }
  const count = attempts.length
  await runtime.handleServerMessage(chat, active)
  await runtime.handleServerMessage(chat, active)
  expect(attempts).toHaveLength(count)
  expect(journal.list(chat, 'first')).toEqual([ordinary, live])
  expect(journal.list(chat, 'second')).toEqual([other])
  expect(journal.list('another-chat', 'first')).toHaveLength(1)
  expect(await command('/delivery pending')).not.toContain(stale.id)
  expect(await command('/retry ' + stale.id)).toContain('暂无')
  await runtime.handleServerMessage(chat, { ...request, requestId: 'live' })
  expect(attempts).toHaveLength(count + 2)
  await restart()
  await runtime.handleServerMessage(chat, { ...snapshot, turnActive: false, toolRequestIds: [] })
  expect(journal.list(chat, 'first')).toEqual([ordinary])
})

async function deliveryFile() {
  const journal = new WechatDeliveryJournal('fixture-account')
  journal.save(chat, createBatch('media-session', textItems('initial')))
  const directory = join(getEchoFlowInternalDir(), 'wechat-delivery')
  return join(directory, (await readdir(directory))[0]!)
}

it.each(['online', 'restarted'])('preserves unrelated legacy receipts when retiring approvals (%s)', async state => {
  runtime.sessionStore.set(chat, 'first', home)
  const file = await deliveryFile()
  replies.push(Response.json({ ret: 42 }))
  await expect(runtime.handleServerMessage(chat, request)).rejects.toThrow()
  const stale = new WechatDeliveryJournal('fixture-account').list(chat, 'first')[0]!
  const legacy = {
    id: 'unsent', sessionId: 'second', revision: 1, extension: 'batch', transferReason: 'upload',
    items: [{
      clientId: 'original', state: 'rejected', extension: 'item',
      payload: { kind: 'media', mode: 'send', source: 'doc.pdf', image: false, digest: 'legacy' },
    }],
  }
  const data = { version: 1, extension: 'file', batches: [stale, legacy] }
  await writeFile(file, JSON.stringify(data))
  if (state === 'restarted') await restart()
  const owner = spyOn(runtime.bridge, 'getSessionId').mockReturnValue('second')
  try {
    await runtime.handleServerMessage(chat, { ...snapshot, toolRequestIds: [] })
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(data)
    owner.mockReturnValue('first')
    await runtime.handleServerMessage(chat, { ...snapshot, toolRequestIds: [] })
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ ...data, batches: [legacy] })
  } finally {
    owner.mockRestore()
  }
})

it('reads old file failures and preserves unknown fields and locked payloads across manual review', async () => {
  runtime.sessionStore.set(chat, 'media-session', home)
  await writeFile(join(home, 'legacy.pdf'), 'fixture')
  const file = await deliveryFile()
  const payload = { kind: 'media', mode: 'send', source: 'legacy.pdf', image: false, digest: 'legacy' }
  const legacy = {
    id: 'legacy', sessionId: 'media-session', revision: 1, extension: 'batch',
    items: [{ clientId: 'old', state: 'unknown', payload, extension: 'item' }],
  }
  const unsent = {
    ...legacy, id: 'unsent', transferReason: 'ticket',
    items: [{ clientId: 'unsent-client', state: 'rejected', payload }],
  }
  await writeFile(file, JSON.stringify({ version: 1, extension: 'file', batches: [legacy, unsent] }))
  await restart()
  expect(await command('/delivery unsent')).toContain('未发送 1')
  expect(await command('/delivery pending')).toContain('legacy')
  expect(await command('/delivery mark legacy 1 missing')).toContain('第 1 项未收到')
  expect(await command('/retry legacy 1')).toContain('未知 1')
  expect(uploadRequests).toHaveLength(0)
  const saved = JSON.parse(await readFile(file, 'utf8'))
  expect(saved.extension).toBe('file')
  expect(saved.batches[0].extension).toBe('batch')
  expect(saved.batches[0].items[0]).toMatchObject({ state: 'unknown', extension: 'item' })
  expect(saved.batches[1].items[0].state).toBe('prepared')
})

it('keeps manual review separate from a live approval, its replay and its settlement', async () => {
  replies.push(Error('lost'))
  await expect(runtime.handleServerMessage(chat, request)).rejects.toThrow()
  const id = /微信投递批次 (\S+)/.exec(await command('/delivery'))![1]!
  expect(await command('/delivery mark ' + id + ' 1 received')).toContain('人工核对：第 1 项已收到')
  await runtime.handleServerMessage(chat, request)
  expect(runtime.getRuntimeState(chat).pendingPermissionCount).toBe(1)
  expect(attempts.filter(attempt => attempt.item_list[0].text_item.text.includes('/allow approval'))).toHaveLength(1)
  await runtime.handleServerMessage(chat, { ...snapshot, toolRequestIds: [] })
  expect(runtime.getRuntimeState(chat).pendingPermissionCount).toBe(0)
  expect(await command('/delivery ' + id)).toContain('暂无')
})

async function acknowledgeApproval() {
  runtime.sessionStore.set(chat, 'first', home)
  replies.push(Error('lost receipt'))
  await expect(runtime.handleServerMessage(chat, request)).rejects.toThrow('lost receipt')
  const id = /微信投递批次 (\S+)/.exec(await command('/delivery'))![1]!
  expect(await command('/delivery mark ' + id + ' 1 received')).toContain('人工核对：第 1 项已收到')
  return id
}

function approvalRecipients(requestId: string) {
  return attempts.filter(attempt => attempt.item_list[0].text_item.text.includes('/allow ' + requestId))
    .map(attempt => attempt.to_user_id)
}

it('keeps the reviewed WeChat approval without redelivery after a failed /new connection', async () => {
  const id = await acknowledgeApproval()
  const create = spyOn(AdapterHttpClient.prototype, 'createSession').mockResolvedValueOnce('second')
  const ws = sockets as unknown as { default: () => WechatPeer }
  const candidate = new WechatPeer()
  const socket = spyOn(ws, 'default').mockImplementation(() => candidate)
  Object.assign(socket, { OPEN: 1, CLOSED: 3 })
  const open = spyOn(runtime.bridge, 'waitForOpen').mockImplementationOnce(async () => {
    await candidate.receive({ ...request, requestId: 'candidate' })
    return false
  })
  try {
    expect(await command('/new')).toContain('连接服务器超时')
    expect(approvalRecipients('candidate')).toEqual([])
    expect(runtime.getRuntimeState(chat).pendingPermissionCount).toBe(1)
    expect(await command('/delivery ' + id)).toContain('人工核对：第 1 项已收到')
    await runtime.handleServerMessage(chat, request)
    expect(approvalRecipients(request.requestId)).toEqual([chat])
  } finally {
    open.mockRestore()
    socket.mockRestore()
    create.mockRestore()
  }
})

it('keeps a reviewed approval through /new, /sessions, /resume and a restarted connection', async () => {
  const first = { id: 'first', title: '原会话', workDir: home, modifiedAt: '2026-12-20T12:00:00Z', messageCount: 1 }
  const decisions: string[] = []
  const server = Bun.serve<{ sessionId: string }>({
    hostname: '127.0.0.1', port: 0,
    fetch(incoming, local) {
      const path = new URL(incoming.url).pathname
      if (path.startsWith('/ws/') && local.upgrade(incoming, { data: { sessionId: path.slice(4) } })) return
      if (path === '/api/sessions/power-activity-lease') return Response.json({ ok: true })
      if (path === '/api/sessions/first') return Response.json(first)
      if (path === '/api/sessions' && incoming.method === 'POST') return Response.json({ sessionId: 'second' })
      if (path === '/api/sessions') return Response.json({ sessions: [first], total: 1 })
      return new Response(null, { status: 404 })
    },
    websocket: {
      open(socket) {
        const active = socket.data.sessionId === first.id
        if (active) socket.send(JSON.stringify(request))
        socket.send(JSON.stringify({
          type: snapshot.type, turnActive: active, toolRequestIds: active ? [request.requestId] : [], computerUseRequestIds: [],
        }))
      },
      message(socket, raw) {
        if (JSON.parse(String(raw)).type === 'permission_response') decisions.push(socket.data.sessionId)
      },
    },
  })
  const transport = globalThis.fetch
  try {
    process.env.ADAPTER_SERVER_URL = 'ws://' + server.url.host
    globalThis.fetch = ((input, init) => String(input).startsWith(server.url.href)
      ? originalFetch(input, init) : transport(input, init)) as typeof fetch
    await restart()
    const id = await acknowledgeApproval()
    expect(await command('/new')).toContain('已新建会话')
    expect(await command('/delivery ' + id)).toContain('暂无')
    expect(await command('/channel')).toContain('待审批 0 项')
    for (const restarted of [false, true]) {
      if (restarted) await restart()
      expect(await command('/sessions')).toContain('1. 原会话')
      expect(await command('/resume 1')).toContain('已恢复会话：原会话')
      expect(approvalRecipients(request.requestId)).toEqual([chat])
      expect(await command('/delivery ' + id)).toContain('人工核对：第 1 项已收到')
      expect(await command('/channel')).toContain('待审批 1 项')
    }
    expect(decisions).toEqual([])
  } finally {
    globalThis.fetch = transport
    runtime.bridge.destroy()
    await server.stop(true)
  }
})

it('isolates a reviewed approval by account and chat and retires it only on a complete tool snapshot', async () => {
  const id = await acknowledgeApproval()
  await restart('another-account')
  expect(await command('/delivery ' + id)).toContain('暂无')
  await runtime.handleServerMessage(chat, { ...snapshot, toolRequestIds: [] })
  await restart()
  const other = 'other-chat'
  await writeFile(join(home, 'adapters.json'), JSON.stringify({ wechat: { allowedUsers: [chat, other] } }))
  runtime.sessionStore.set(other, 'first', home)
  expect(await command('/delivery ' + id, other)).toContain('暂无')
  expect(attempts.at(-1)?.to_user_id).toBe(other)
  await runtime.handleServerMessage(other, request)
  await runtime.handleServerMessage(chat, request)
  await runtime.handleServerMessage(chat, { type: snapshot.type, turnActive: false, computerUseRequestIds: [] })
  await runtime.handleServerMessage(chat, { ...snapshot, toolRequestIds: [null] })
  expect(await command('/channel')).toContain('待审批 1 项')
  await runtime.handleServerMessage(chat, request)
  expect(approvalRecipients(request.requestId)).toEqual([chat, other])
  await runtime.handleServerMessage(chat, { type: 'permission_resolved', permissionType: 'tool', requestId: request.requestId })
  expect(await command('/channel')).toContain('待审批 0 项')
  expect(await command('/delivery ' + id)).toContain('人工核对：第 1 项已收到')
  await runtime.handleServerMessage(chat, { ...request, requestId: 'fresh' })
  await runtime.handleServerMessage(chat, { ...snapshot, toolRequestIds: ['fresh'], computerUseRequestIds: [] })
  expect(await command('/delivery ' + id)).toContain('暂无')
  expect(await command('/retry ' + id)).toContain('暂无')
  expect(approvalRecipients('fresh')).toEqual([chat])
  await runtime.handleServerMessage(other, request)
  expect(approvalRecipients(request.requestId)).toEqual([chat, other])
})

class WechatPeer extends EventEmitter {
  readyState = 1
  sent: unknown[] = []

  send(raw: string) {
    const frame = JSON.parse(raw)
    this.sent.push(frame)
    if (frame.content === '/clear') {
      this.emit('message', JSON.stringify({ type: 'system_notification', subtype: 'session_cleared', clearRequestId: frame.clearRequestId }))
    }
  }

  close(code: number) {
    this.readyState = 3
    this.emit('close', code, 'fixture')
  }

  async receive(...frames: ServerMessage[]) {
    // Wait for the real bridge queue even when every frame should be ignored.
    const tracked = spyOn(adapterMigrationLifecycle, 'track')
    try {
      for (const frame of frames) this.emit('message', JSON.stringify(frame))
      const handlers = tracked.mock.calls.map(([operation]) => operation)
      await Promise.all(handlers)
      expect(handlers).toHaveLength(frames.length)
    } finally {
      tracked.mockRestore()
    }
  }
}

it.each(['after /new', 'during /new', 'during /clear'])(
  'isolates WeChat socket delivery when the same session ID is rebound %s', async stage => {
    const sessionId = 'reused'
    const project = await mkdtemp(join(home, 'selected-'))
    const other = new SessionStore(undefined, { platform: 'wechat', accountId: 'fixture-account' })
    const rebind = () => other.set(chat, sessionId, project)
    const peers: WechatPeer[] = []
    const ws = sockets as unknown as { default: () => WechatPeer }
    const socket = spyOn(ws, 'default').mockImplementation(() => {
      if (stage === 'during /new' && !peers.length) rebind()
      const peer = new WechatPeer()
      queueMicrotask(() => peer.emit('message', JSON.stringify({ type: 'connected', clearReceipts: true })))
      peers.push(peer)
      return peer
    })
    Object.assign(socket, { OPEN: 1, CLOSED: 3 })
    const markActive = spyOn(runtime.bridge, 'markActive')
    const transport = globalThis.fetch
    globalThis.fetch = (async (input, init) => {
      if (String(input) === 'http://fixture.invalid/api/sessions' && init?.method === 'POST') {
        return Response.json({ sessionId })
      }
      if (String(input) === 'http://fixture.invalid/api/sessions/' + sessionId) {
        return Response.json({ workDir: project })
      }
      return transport(input, init)
    }) as typeof fetch
    try {
      const opened = await command('/new')
      if (stage === 'during /new') expect(opened).toBe('无法创建会话: ' + BINDING_CHANGED_NOTICE)
      else expect(opened).toContain('已新建会话')
      if (stage === 'after /new') rebind()
      if (stage === 'during /clear') {
        markActive.mockImplementationOnce(rebind)
        expect(await command('/clear')).toBe(BINDING_CHANGED_NOTICE)
      }
      const selected = other.get(chat)
      expect(selected).toMatchObject({ sessionId, workDir: project })
      const old = peers[0]!
      const before = attempts.length
      await old.receive(
        { type: 'content_delta', text: 'old reply' }, { type: 'message_complete' },
        request, { type: 'error', code: 'CLI_ERROR', message: 'old error' },
      )
      expect(attempts).toHaveLength(before)
      expect(runtime.getRuntimeState(chat).pendingPermissionCount).toBe(0)
      expect(new WechatDeliveryJournal('fixture-account').list(chat, sessionId)).toEqual([])
      expect(await command('/clear')).toBe(BINDING_CHANGED_NOTICE)
      expect(attempts).toHaveLength(before + 1)
      expect(old.sent).toEqual([])
      expect(runtime.sessionStore.get(chat)).toEqual(selected)

      old.close(1000)
      expect(await command('清空')).toBe('已清空当前会话上下文。')
      expect(peers).toHaveLength(2)
      const current = peers[1]!
      expect(current.sent).toEqual([expect.objectContaining({ type: 'user_message', content: '/clear' })])
      const deliveryStart = attempts.length
      await current.receive({ type: 'content_delta', text: 'new reply' }, { type: 'message_complete' }, request)
      expect(attempts.slice(deliveryStart).map(item => item.to_user_id)).toEqual([chat, chat])
      expect(attempts[deliveryStart]?.item_list[0].text_item.text).toBe('new reply')
      expect(approvalRecipients(request.requestId)).toEqual([chat])
      expect(runtime.getRuntimeState(chat).pendingPermissionCount).toBe(1)
      expect(runtime.sessionStore.get(chat)).toEqual(selected)
    } finally {
      runtime.bridge.destroy()
      globalThis.fetch = transport
      markActive.mockRestore()
      socket.mockRestore()
    }
  },
)

it.each(['switched', 'removed'])('drops late WeChat output from the previous socket after the binding is %s', async change => {
  const journal = new WechatDeliveryJournal('fixture-account')
  runtime.sessionStore.set(chat, 'first', home)
  const owner = spyOn(runtime.bridge, 'getSessionId').mockReturnValue('first')
  try {
    if (change === 'switched') runtime.sessionStore.set(chat, 'second', home)
    else runtime.sessionStore.delete(chat)
    await runtime.handleServerMessage(chat, { type: 'content_delta', text: 'late from first' })
    await runtime.handleServerMessage(chat, { type: 'message_complete' })
    await runtime.handleServerMessage(chat, { type: 'error', message: 'late error' })
    expect(attempts).toEqual([])
    expect(journal.list(chat, 'first')).toEqual([])
    expect(journal.list(chat, 'second')).toEqual([])
    expect(journal.list(chat, null)).toEqual([])
    runtime.sessionStore.set(chat, 'second', home)
    owner.mockReturnValue('second')
    await runtime.handleServerMessage(chat, { type: 'content_delta', text: 'second reply' })
    await runtime.handleServerMessage(chat, { type: 'message_complete' })
    expect(attempts.map(item => item.item_list[0].text_item.text)).toEqual(['second reply'])
    expect(journal.list(chat, 'second')).toHaveLength(1)
  } finally {
    owner.mockRestore()
  }
})

it('does not flush a pending WeChat reply after its socket is replaced', async () => {
  const journal = new WechatDeliveryJournal('fixture-account')
  runtime.sessionStore.set(chat, 'first', home)
  const owner = spyOn(runtime.bridge, 'getSessionId').mockReturnValue('first')
  try {
    await runtime.handleServerMessage(chat, { type: 'content_delta', text: 'pending' })
    owner.mockReturnValue('second')
    await runtime.handleServerMessage(chat, { type: 'message_complete' })
    expect(attempts).toEqual([])
    expect(journal.list(chat, 'first')).toEqual([])
    runtime.sessionStore.set(chat, 'second', home)
    await runtime.handleServerMessage(chat, { type: 'content_delta', text: 'second reply' })
    await runtime.handleServerMessage(chat, { type: 'message_complete' })
    expect(attempts.map(item => item.item_list[0].text_item.text)).toEqual(['second reply'])
  } finally {
    runtime.clearTransientChatState(chat)
    owner.mockRestore()
  }
})

it('ignores late approval frames from a different session with the same request ID', async () => {
  const id = await acknowledgeApproval()
  const owner = spyOn(runtime.bridge, 'getSessionId').mockReturnValue('second')
  try {
    const before = attempts.length
    await runtime.handleServerMessage(chat, { type: 'permission_resolved', permissionType: 'tool', requestId: request.requestId })
    await runtime.handleServerMessage(chat, {
      type: 'error', code: 'PERMISSION_RESPONSE_DROPPED', permissionType: 'tool', requestId: request.requestId, message: 'late',
    })
    await runtime.handleServerMessage(chat, { ...snapshot, toolRequestIds: [], computerUseRequestIds: [] })
    await runtime.handleServerMessage(chat, { ...request, requestId: 'late' })
    expect(attempts).toHaveLength(before)
    expect(await command('/channel')).toContain('待审批 1 项')
    expect(await command('/delivery ' + id)).toContain('人工核对：第 1 项已收到')
    runtime.sessionStore.set(chat, 'second', home)
    await runtime.handleServerMessage(chat, { ...request, toolName: 'Write' })
    expect(attempts.at(-1)!.item_list[0].text_item.text).toContain('Write')
    expect(await command('/delivery ' + id)).toContain('暂无')
  } finally {
    owner.mockRestore()
  }
})

it.each(['switched', 'revoked', 'rebound'])('does not resend an approval after a late context rejection when access is %s', async change => {
  runtime.sessionStore.set(chat, 'first', home)
  await setContext()
  const held = Promise.withResolvers<Response>()
  replies.push(held.promise)
  const sending = runtime.handleServerMessage(chat, request)
  try {
    await eventually(() => attempts.length === 1)
    if (change === 'revoked') await writeFile(join(home, 'adapters.json'), '{}')
    else runtime.sessionStore.set(chat, change === 'rebound' ? 'first' : 'second', home)
  } finally {
    held.resolve(Response.json({ ret: -14 }))
    await sending
  }
  expect(attempts).toHaveLength(1)
  expect(attempts[0]?.context_token).toBe('fixture-context')
})

it('holds a rejected approval retry when the same session and directory have been rebound', async () => {
  runtime.sessionStore.set(chat, 'first', home)
  const socket = new AbortController()
  const signal = spyOn(runtime.bridge, 'getSessionSignal').mockReturnValue(socket.signal)
  const owner = spyOn(runtime.bridge, 'getSessionId').mockReturnValue('first')
  try {
    bindSessionHandler(chat, runtime.bridge, runtime.sessionStore.get(chat)!, () => {})
    replies.push(Response.json({ ret: 42 }))
    await expect(runtime.handleServerMessage(chat, request)).rejects.toThrow('returned 42')
    const batch = new WechatDeliveryJournal('fixture-account').list(chat, 'first')[0]!
    runtime.sessionStore.set(chat, 'first', home)
    await command('/retry ' + batch.id)
    expect(approvalRecipients(request.requestId)).toEqual([chat])
  } finally {
    owner.mockRestore()
    signal.mockRestore()
  }
})

it('keeps a late approval receipt isolated when another session reuses the request ID', async () => {
  runtime.sessionStore.set(chat, 'first', home)
  const held = Promise.withResolvers<Response>()
  replies.push(held.promise)
  const sending = runtime.handleServerMessage(chat, longRequest)
  try {
    await eventually(() => attempts.length === 1)
    runtime.clearTransientChatState(chat)
    runtime.sessionStore.set(chat, 'second', home)
    await runtime.handleServerMessage(chat, request)
  } finally {
    held.resolve(Response.json({ ret: 0 }))
    await sending
  }
  expect(attempts).toHaveLength(2)
  expect(attempts[1]!.item_list[0].text_item.text).toContain('Read')
  await restart()
  runtime.sessionStore.set(chat, 'first', home)
  await runtime.handleServerMessage(chat, longRequest)
  expect(attempts).toHaveLength(2)
  expect(await command('/delivery')).toContain('未知 1')
})

it.each(['ticket', 'upload', 'timeout', 'rejected', 'unknown'] as const)('sanitizes and retains %s failures across restart', async failure => {
  runtime.sessionStore.set(chat, 'media-session', home)
  await writeFile(join(home, 'private.pdf'), 'fixture')
  const transport = globalThis.fetch
  const secret = join(home, 'private.pdf')
  globalThis.fetch = (async (input, init) => {
    if (failure === 'ticket' && String(input).endsWith('/getuploadurl')) return Response.json({ ret: 42, errmsg: secret })
    if (failure === 'upload' && String(input).includes('/c2c/upload?')) throw Error(secret)
    if (failure === 'timeout' && String(input).includes('/c2c/upload?')) throw new DOMException(secret, 'TimeoutError')
    return transport(input, init)
  }) as typeof fetch
  if (failure === 'rejected' || failure === 'unknown') {
    replies.push(Response.json({ ret: 0 }), failure === 'unknown' ? Error(secret) : Response.json({ ret: 42, errmsg: secret }))
  }
  await command('/send private.pdf')
  await waitForTransfer()
  globalThis.fetch = transport
  await restart()
  const status = await command('/delivery')
  expect(status).toContain({
    ticket: '获取上传凭证失败', upload: '文件上传失败', timeout: '文件发送超时',
    rejected: '微信拒绝投递', unknown: '投递回执未确认',
  }[failure])
  expect(JSON.stringify(attempts)).not.toContain(home)
  if (failure === 'ticket' || failure === 'upload' || failure === 'timeout') {
    expect(status).toContain('未发送 1')
    expect(status).toContain('明确拒绝 0')
    expect(status).toContain(failure === 'ticket' ? '获取上传凭证' : '文件上传')
  }
  if (failure === 'unknown') {
    expect(await command('/retry')).toContain('未知 1')
  } else {
    await command('/retry')
    await waitForTransfer()
    expect(await command('/delivery')).toContain('已确认 1')
    expect(await command('/delivery')).not.toMatch(/失败|拒绝投递/)
  }
})

it('reports the new preparation failure when retrying a rejected file', async () => {
  runtime.sessionStore.set(chat, 'media-session', home)
  await writeFile(join(home, 'private.pdf'), 'fixture')
  replies.push(Response.json({ ret: 0 }), Response.json({ ret: 42 }))
  await command('/send private.pdf')
  await waitForTransfer()
  expect(await command('/delivery')).toContain('明确拒绝 1')
  replies.push(Error(home))
  await command('/retry')
  await restart()
  const status = await command('/delivery')
  expect(status).toContain('准备通知失败')
  expect(status).toContain('未发送 1')
  expect(status).toContain('可补发第 1 项')
  expect(status).not.toContain('微信拒绝投递')
  expect(JSON.stringify(attempts)).not.toContain(home)
  expect(uploads).toHaveLength(1)
})

it('preserves the upload failure when the final status notice loses its receipt', async () => {
  runtime.sessionStore.set(chat, 'media-session', home)
  await writeFile(join(home, 'private.pdf'), 'fixture')
  const transport = globalThis.fetch
  globalThis.fetch = (async (input, init) => String(input).includes('/c2c/upload?')
    ? new Response(null) : transport(input, init)) as typeof fetch
  replies.push(Response.json({ ret: 0 }), Error('lost'))
  await command('/send private.pdf')
  await waitForTransfer()
  await restart()
  globalThis.fetch = transport
  const status = await command('/delivery')
  expect(status).toContain('文件上传失败')
  expect(status).toContain('未发送 1')
  expect(attempts).toHaveLength(3)
})

it('defers review of an open reply until all its chunks have settled', async () => {
  runtime.sessionStore.set(chat, 'stream', home)
  replies.push(Error('lost'))
  await runtime.handleServerMessage(chat, { type: 'content_delta', text: 'X'.repeat(210) })
  await eventually(() => attempts.some(item => item.item_list[0].text_item?.text.includes('未知 1')))
  const id = /微信投递批次 (\S+)/.exec(await command('/delivery'))![1]!
  expect(await command('/delivery mark ' + id + ' 1 received')).toContain('正在发送')
  await runtime.handleServerMessage(chat, { type: 'content_delta', text: 'tail' })
  await runtime.handleServerMessage(chat, { type: 'message_complete' })
  const checked = await command('/delivery mark ' + id + ' 1 missing')
  expect(checked).toContain('人工核对：第 1 项未收到')
  expect(checked).toContain('已确认 1')
  expect(attempts.filter(item => item.item_list[0].text_item.text === 'tail')).toHaveLength(1)
})

it.each(['same', 'split', 'in-flight', 'partial', 'reordered', 'empty', 'legacy', 'unidentified', 'stopped', 'switched'])(
  'recovers only unsubmitted WeChat output after a socket disconnect (%s)', async scenario => {
    const peers: Bun.ServerWebSocket<undefined>[] = []
    const stops: unknown[] = []
    const server = Bun.serve<undefined>({
      hostname: '127.0.0.1', port: 0,
      fetch(req, server) {
        if (server.upgrade(req)) return
        return new Response(null, { status: 404 })
      },
      websocket: {
        open(socket) { peers.push(socket) },
        message(_socket, raw) {
          const frame = JSON.parse(String(raw))
          if (frame.type === 'stop_generation') stops.push(frame)
        },
      },
    })
    const send = (frame: object) => peers.at(-1)!.send(JSON.stringify(frame))
    const transport = globalThis.fetch
    const receipt = Promise.withResolvers<Response>()
    try {
      process.env.ADAPTER_SERVER_URL = 'ws://' + server.url.host
      globalThis.fetch = (async (input, init) => String(input) === server.url.href + 'api/sessions/power-activity-lease'
        ? Response.json({ ok: true }) : transport(input, init)) as typeof fetch
      await restart()
      await writeFile(join(home, 'doc.pdf'), 'contents')
      const sessionId = 'media-session'
      const ids = ['A', 'B']
      runtime.sessionStore.set(chat, sessionId, home)
      runtime.bridge.connectSession(chat, sessionId)
      const completed = Promise.withResolvers<void>()
      runtime.bridge.onServerMessage(chat, async frame => {
        await runtime.handleServerMessage(chat, frame)
        if (frame.type === 'message_complete') completed.resolve()
      })
      await eventually(() => peers.length === 1)
      if (scenario === 'stopped') send({ type: 'connected', sessionId, stopTurnId: 'B' })
      if (scenario !== 'unidentified') {
        send({ type: 'input_turn_start', messageUuids: ids })
        send({ type: 'user_message_replay', messageUuid: 'B', content: 'question' })
      }
      const prefix = 'X'.repeat(210)
      const split = scenario === 'split' || scenario === 'in-flight'
      if (scenario === 'in-flight') replies.push(receipt.promise)
      send({ type: 'content_delta', text: split ? prefix + '\nMEDIA: doc' : 'before [文件](doc.pdf)' })
      send({ type: 'content_start', blockType: 'text' })
      await eventually(() => runtime.getRuntimeState(chat).state === 'streaming')
      if (split) await eventually(() => attempts.length === 1)
      if (scenario === 'stopped') {
        expect(await command('/stop')).toContain('已发送停止信号')
        await eventually(() => stops.length > 0)
        expect(stops).toEqual([{ type: 'stop_generation', target: { sessionId, turnId: 'B' } }])
        attempts.length = 0
      }
      const old = runtime.bridge.getSessionSignal(chat)!
      peers[0]!.close(1012)
      await eventually(() => old.aborted)
      if (scenario === 'switched') {
        runtime.clearTransientChatState(chat)
        runtime.sessionStore.set(chat, 'other-session', home)
      }
      const target = runtime.sessionStore.get(chat)!.sessionId
      if (scenario !== 'same') runtime.bridge.connectSession(chat, target)
      await eventually(() => peers.length === 2)
      send({ type: 'connected', sessionId: target, stopTurnId: 'B' })
      send({ type: 'browser_activity', sessionId: target, activities: [] })
      if (scenario !== 'legacy') {
        const alternateIds: Record<string, string[]> = { partial: ['B'], empty: [], reordered: ['B', 'A'] }
        const messageUuids = alternateIds[scenario] ?? ids
        send({ type: 'input_turn_snapshot', messageUuids })
      }
      send({ type: 'permission_requests_snapshot', toolRequestIds: [], turnActive: true })
      send({ type: 'content_delta', text: split ? '.pdf\nafter' : 'after' })
      send({ type: 'message_complete' })
      await completed.promise
      if (scenario === 'in-flight') {
        receipt.resolve(Response.json({ ret: 0 }))
        await Bun.sleep(0)
        const batches = new WechatDeliveryJournal('fixture-account').list(chat, sessionId)
        expect(batches.flatMap(batch => batch.items).filter(item => item.state === 'unknown')
          .map(item => item.clientId)).toEqual([attempts[0]!.client_id])
      }
      const recovered = scenario === 'same' || split
      const sent = attempts.map(attempt => attempt.item_list[0].text_item?.text ?? 'file')
      expect(sent).toEqual(recovered ? [split ? prefix : 'before', 'file', 'after'] : ['after'])
      expect(uploads).toHaveLength(recovered ? 1 : 0)
      expect(new Set(attempts.map(item => item.client_id)).size).toBe(attempts.length)
    } finally {
      receipt.resolve(Response.json({ ret: 0 }))
      globalThis.fetch = transport
      runtime.clearTransientChatState(chat)
      runtime.bridge.destroy()
      await server.stop(true)
    }
  },
)

it.each(['threshold', 'timer', 'continued'])('delivers a trailing MEDIA line once after an early flush (%s)', async mode => {
  runtime.sessionStore.set(chat, 'media-session', home)
  await writeFile(join(home, 'doc.pdf'), 'original')
  const prefix = mode === 'timer' ? 'intro' : 'X'.repeat(210)
  const path = mode === 'continued' ? './doc' : './doc.pdf'
  await runtime.handleServerMessage(chat, { type: 'content_delta', text: prefix + '\nMEDIA: ' + path })
  if (mode === 'timer') await Bun.sleep(3000)
  await eventually(() => attempts.length === 1)
  expect(attempts[0]!.item_list[0].text_item.text).toBe(prefix)
  expect(uploadRequests).toHaveLength(0)
  if (mode === 'continued') await runtime.handleServerMessage(chat, { type: 'content_delta', text: '.pdf' })
  await runtime.handleServerMessage(chat, { type: 'message_complete' })
  const [batch] = new WechatDeliveryJournal('fixture-account').list(chat, 'media-session')
  expect(batch!.items.map(item => item.state)).toEqual(['confirmed', 'confirmed'])
  await command('/retry ' + batch!.id)
  expect(replyTransfers()).toEqual({ tickets: 1, uploads: 1, submissions: [batch!.items[1]!.clientId] })
})

it.each(['', 'tail'])('reports an early attachment failure once at stream completion with suffix "%s"', async suffix => {
  runtime.sessionStore.set(chat, 'media-session', home)
  await writeFile(join(home, 'doc.pdf'), 'original')
  const transport = globalThis.fetch
  globalThis.fetch = (async (input, init) => String(input).includes('/c2c/upload?')
    ? new Response(null) : transport(input, init)) as typeof fetch
  await runtime.handleServerMessage(chat, { type: 'content_delta', text: 'X'.repeat(210) + ' [文件](doc.pdf)' })
  await eventually(() => attempts.some(item => item.item_list[0].text_item?.text.includes('正在发送')))
  if (suffix) await runtime.handleServerMessage(chat, { type: 'content_delta', text: suffix })
  await runtime.handleServerMessage(chat, { type: 'message_complete' })
  const reports = attempts.map(item => item.item_list[0].text_item?.text).filter(text => text?.includes('微信投递批次'))
  expect(reports).toHaveLength(2)
  const id = /微信投递批次 (\S+)/.exec(reports[0]!)![1]!
  expect(reports[0]).not.toContain('/retry')
  expect(reports[1]).toContain('文件上传失败')
  expect(reports[1]).toContain('/retry ' + id)
  expect(reports[1]).toContain(suffix ? '已确认 2' : '已确认 1')
  expect(uploadRequests).toHaveLength(1)
})

it('keeps an attachment without an upload receipt unsent and retryable', async () => {
  runtime.sessionStore.set(chat, 'media-session', home)
  await writeFile(join(home, 'doc.pdf'), 'fixture')
  const transport = globalThis.fetch
  globalThis.fetch = (async (input, init) => String(input).includes('/c2c/upload?')
    ? new Response(null) : transport(input, init)) as typeof fetch
  await runtime.handleServerMessage(chat, { type: 'content_delta', text: '[文件](doc.pdf)' })
  await runtime.handleServerMessage(chat, { type: 'message_complete' })
  globalThis.fetch = transport
  const status = await command('/delivery')
  expect(status).toContain('文件上传失败')
  expect(status).toContain('未发送 1')
  expect(status).toContain('明确拒绝 0')
  expect(await command('/retry')).toContain('已确认 1')
  expect(await command('/delivery')).not.toContain('文件上传失败')
})

it('notifies before falling back to the original when FFmpeg is not installed', async () => {
  runtime.sessionStore.set(chat, 'media-session', home)
  await writeFile(join(home, 'audio.wav'), 'fixture')
  const original = process.env.PATH
  try {
    process.env.PATH = home
    await command('/transcode audio.wav')
    await waitForTransfer()
    expect(JSON.stringify(attempts)).toContain('将发送原文件')
    expect(uploads).toHaveLength(1)
  } finally {
    if (original === undefined) delete process.env.PATH
    else process.env.PATH = original
  }
})

async function eventually(predicate: () => boolean) {
  for (let count = 0; count < 200; count++) {
    if (predicate()) return
    await Bun.sleep(10)
  }
  throw Error('Media operation did not settle')
}

async function videoInput(background?: (job: Promise<void>) => void) {
  await runtime.routeUserMessage({
    message_id: sequence++, from_user_id: chat, item_list: [
      { type: 1, text_item: { text: '描述画面' } },
      { type: 5, video_item: { media: { encrypt_query_param: 'video-ticket' } } },
    ],
  }, undefined, background)
}

it('holds the original WeChat video after its work directory changes mid-download', async () => {
  runtime.sessionStore.set(chat, 'session', home)
  const other = await mkdtemp(join(home, 'other-'))
  spyOn(runtime.bridge, 'isSessionOpen').mockReturnValue(true)
  spyOn(runtime.typingController, 'start').mockImplementation(() => {})
  const send = spyOn(runtime.bridge, 'sendUserMessage').mockReturnValue(true)
  const transport = globalThis.fetch
  globalThis.fetch = (async (input, init) => {
    if (String(input).includes('/c2c/download?')) runtime.sessionStore.set(chat, 'session', other)
    return transport(input, init)
  }) as typeof fetch
  const jobs: Promise<void>[] = []
  await videoInput(job => jobs.push(job))
  await Promise.all(jobs)
  expect(runtime.sessionStore.get(chat)?.workDir).toBe(other)
  expect(send).not.toHaveBeenCalled()
  expect(JSON.stringify(attempts)).toContain('绑定已变更')
})

async function executable(name: string, script: string) {
  await writeFile(join(home, name), '#!/bin/sh\n' + script + '\n', { mode: 0o700 })
}

it('preserves the original video and prompt without FFmpeg and handles missing TTS locally', async () => {
  runtime.sessionStore.set(chat, 'session', home)
  spyOn(runtime.bridge, 'isSessionOpen').mockReturnValue(true)
  spyOn(runtime.typingController, 'start').mockImplementation(() => {})
  const send = spyOn(runtime.bridge, 'sendUserMessage').mockReturnValue(true)
  await videoInput()
  await eventually(() => JSON.stringify(attempts).includes('FFmpeg'))
  expect(send).toHaveBeenCalledWith(chat, '描述画面', [expect.objectContaining({ type: 'file', mimeType: 'video/mp4' })])
  await command('/speak 你好')
  await eventually(() => JSON.stringify(attempts).includes('eSpeak NG'))
  expect(await command('/speak ' + '字'.repeat(501))).toContain('500')
  await command('继续')
  expect(send).toHaveBeenCalledTimes(2)
})

it.skipIf(process.platform === 'win32')('delivers the video, extracted image and transcript together through the chat route', async () => {
  await executable('ffprobe', 'echo \'{"format":{"duration":"5"},"streams":[{"codec_type":"video"},{"codec_type":"audio"}]}\'')
  await executable('ffmpeg', 'case "$*" in *s16le*) printf "%160960s" "";; *) printf "jpeg";; esac')
  runtime.sessionStore.set(chat, 'session', home)
  spyOn(runtime.bridge, 'isSessionOpen').mockReturnValue(true)
  spyOn(runtime.typingController, 'start').mockImplementation(() => {})
  const send = spyOn(runtime.bridge, 'sendUserMessage').mockReturnValue(true)
  await videoInput()
  await eventually(() => send.mock.calls.length > 0)
  expect(send).toHaveBeenCalledWith(chat, expect.stringContaining('描述画面'), [
    expect.objectContaining({ type: 'file', mimeType: 'video/mp4' }),
    expect.objectContaining({ type: 'image', mimeType: 'image/jpeg', data: Buffer.from('jpeg').toString('base64') }),
  ])
  expect(send.mock.calls[0]?.[1]).toContain('转写样本')
  expect(send.mock.calls[0]?.[1]).toContain('[0.00–5.00 秒]')
})

it.skipIf(process.platform === 'win32')('allows text while probing, cancels the child, and bounds tool output', async () => {
  await executable('ffprobe', 'exec /bin/sleep 30')
  runtime.sessionStore.set(chat, 'session', home)
  spyOn(runtime.bridge, 'isSessionOpen').mockReturnValue(true)
  spyOn(runtime.typingController, 'start').mockImplementation(() => {})
  const send = spyOn(runtime.bridge, 'sendUserMessage').mockReturnValue(true)
  await videoInput()
  await command('先处理文字')
  expect(send).toHaveBeenCalledWith(chat, '先处理文字', undefined)
  expect(await command('/cancel')).toContain('已取消媒体')
  await expect(mediaTools.runMediaTool('ffprobe', [], AbortSignal.timeout(50), 64)).rejects.toMatchObject({ name: 'TimeoutError' })
  await executable('ffmpeg', 'echo oversized')
  await expect(mediaTools.runMediaTool('ffmpeg', [], new AbortController().signal, 2)).rejects.toThrow('size limit')
  expect(send).toHaveBeenCalledTimes(1)
})

function bindRunningReply() {
  runtime.sessionStore.set(chat, 'session', home)
  spyOn(runtime.bridge, 'isSessionOpen').mockReturnValue(true)
  spyOn(runtime.bridge, 'getSessionId').mockReturnValue('session')
  spyOn(runtime.bridge, 'getSessionSignal').mockReturnValue(new AbortController().signal)
  spyOn(runtime.bridge, 'getStopTurnId').mockReturnValue('turn')
}

it.each(['message_complete', 'idle', 'snapshot'])('silences a stopped WeChat reply through %s and speaks the next reply', async end => {
  bindRunningReply()
  const stop = spyOn(runtime.bridge, 'sendStopGeneration').mockReturnValue(true)
  const synth = spyOn(mediaTools, 'synthesizeSpeech').mockResolvedValue(Buffer.from(makeWav(0.01)))
  const frame = runtime.handleServerMessage
  try {
    await command('/voice on')
    await frame(chat, { type: 'content_delta', text: '未刷出' })
    await command('/stop')
    expect(stop).toHaveBeenCalledWith(chat)
    await frame(chat, { type: 'content_delta', text: '迟到' })
    if (end === 'message_complete') await frame(chat, { type: 'message_complete' })
    if (end === 'idle') await frame(chat, { type: 'status', state: 'idle' })
    if (end === 'snapshot') await frame(chat, { ...snapshot, turnActive: false, toolRequestIds: [] })
    expect(synth).not.toHaveBeenCalled()

    await frame(chat, { type: 'input_turn_start', messageUuids: ['next'] })
    await frame(chat, { type: 'content_delta', text: '正常' })
    await frame(chat, { type: 'error', code: 'RUNTIME_BUSY', message: 'busy' })
    await frame(chat, { type: 'content_delta', text: '回复' })
    await frame(chat, { type: 'message_complete' })
    await frame(chat, { type: 'status', state: 'idle' })
    await eventually(() => JSON.stringify(attempts).includes('speech.wav'))
    expect(synth.mock.calls.map(([text]) => text)).toEqual(['正常回复'])
    expect(uploads).toHaveLength(1)
    expect(JSON.stringify(attempts)).toContain('正常回复')
  } finally {
    synth.mockRestore()
  }
})

it('keeps speaking the original WeChat reply when stop was not sent', async () => {
  bindRunningReply()
  spyOn(runtime.bridge, 'sendStopGeneration').mockReturnValue(false)
  const synth = spyOn(mediaTools, 'synthesizeSpeech').mockResolvedValue(Buffer.from(makeWav(0.01)))
  try {
    await command('/voice on')
    await runtime.handleServerMessage(chat, { type: 'content_delta', text: '保留' })
    expect(await command('/stop')).toContain('发送失败')
    await runtime.handleServerMessage(chat, { type: 'message_complete' })
    await eventually(() => JSON.stringify(attempts).includes('speech.wav'))
    expect(synth.mock.calls.map(([text]) => text)).toEqual(['保留'])
  } finally {
    synth.mockRestore()
  }
})

it.skipIf(process.platform === 'win32')('synthesizes stdin once per completed reply and supports one-shot speech after disabling', async () => {
  await writeFile(join(home, 'sample.wav'), makeWav(0.01))
  await executable('espeak-ng', '/bin/cat > "$PATH/espeak-ng.input"\n/bin/cat "$PATH/sample.wav"')
  runtime.sessionStore.set(chat, 'session', home)
  expect(await command('/voice on')).toContain('已开启')
  await runtime.handleServerMessage(chat, { type: 'content_delta', text: '你好' })
  await runtime.handleServerMessage(chat, { type: 'content_delta', text: '世界' })
  expect(uploads).toHaveLength(0)
  await runtime.handleServerMessage(chat, { type: 'message_complete' })
  await eventually(() => JSON.stringify(attempts).includes('speech.wav'))
  expect(await readFile(join(home, 'espeak-ng.input'), 'utf8')).toBe('你好世界')
  expect(JSON.stringify(attempts)).toContain('你好世界')
  expect(uploadRequests[0]?.media_type).toBe(3)
  const decipher = createDecipheriv('aes-128-ecb', Buffer.from(String(uploadRequests[0]!.aeskey), 'hex'), null)
  expect(Buffer.concat([decipher.update(uploads[0]!), decipher.final()])).toEqual(Buffer.from(makeWav(0.01)))
  expect(await command('/voice off')).toContain('已关闭')
  await runtime.handleServerMessage(chat, { type: 'content_delta', text: '只发送文字' })
  await runtime.handleServerMessage(chat, { type: 'message_complete' })
  await command('/speak --help')
  await eventually(() => attempts.filter(item => JSON.stringify(item).includes('speech.wav')).length === 2)
  expect(await readFile(join(home, 'espeak-ng.input'), 'utf8')).toBe('--help')
  expect(uploads).toHaveLength(2)
})

it.skipIf(process.platform === 'win32')('locks an uncertain speech receipt and drops synthesis on a session change', async () => {
  await writeFile(join(home, 'sample.wav'), makeWav(0.01))
  await executable('espeak-ng', '/bin/cat > /dev/null\n/bin/cat "$PATH/sample.wav"')
  runtime.sessionStore.set(chat, 'session', home)
  replies.push(new Error('missing receipt'))
  await command('/speak 测试')
  await eventually(() => JSON.stringify(attempts).includes('语音投递未确认'))
  expect(await command('/retry')).toContain('未知 1')
  expect(uploads).toHaveLength(1)
  await executable('espeak-ng', '/bin/cat > /dev/null\n/bin/sleep 0.1\n/bin/cat "$PATH/sample.wav"')
  await command('/voice on')
  await command('/speak 旧会话')
  runtime.sessionStore.set(chat, 'another', home)
  expect(await command('/voice')).toContain('已关闭')
  await Bun.sleep(200)
  expect(uploads).toHaveLength(1)
})

async function waitForTransfer() {
  for (let count = 0; count < 150; count++) {
    const text = attempts.at(-1)?.item_list[0]?.text_item?.text
    if (text?.includes('微信投递批次') && text.includes('已确认 ')) return
    await Bun.sleep(10)
  }
  throw Error('Expected a final transfer report')
}

async function interruptReplyAt(endpoint: 'getuploadurl' | 'upload' | 'sendmessage') {
  runtime.sessionStore.set(chat, 'media-session', home)
  await writeFile(join(home, 'doc.pdf'), 'original')
  // Exit inside the transport so the normal error handler cannot save the batch.
  const child = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', '--eval', `
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname
      if (path.endsWith('/sendmessage') && JSON.parse(init.body).msg.item_list[0].type !== 4) {
        throw Error('Expected a document')
      }
      if (path.endsWith('/' + ${JSON.stringify(endpoint)})) process.exit(0)
      if (path.endsWith('/getuploadurl')) return Response.json({ ret: 0, upload_param: 'ticket' })
      if (path === '/c2c/upload') return new Response(null, { headers: { 'x-encrypted-param': 'handle' } })
      throw Error('Unexpected fixture request')
    }
    const adapter = await import(${JSON.stringify(new URL('../runtime.ts', import.meta.url).href)})
    await adapter.handleServerMessage(${JSON.stringify(chat)}, { type: 'content_delta', text: '[文件](doc.pdf)' })
    await adapter.handleServerMessage(${JSON.stringify(chat)}, { type: 'message_complete' })
    throw Error('Interruption point not reached')
  `], { cwd: home, env: createSandboxedTestEnvironment(home, fixtureEnv()), timeout: 5000, killSignal: 'SIGKILL' })
  expect(child.exitCode, child.stderr.toString()).toBe(0)
  return new WechatDeliveryJournal('fixture-account').list(chat, 'media-session')[0]!
}

function replyTransfers() {
  return {
    tickets: uploadRequests.length, uploads: uploads.length,
    submissions: attempts.filter(attempt => !attempt.item_list[0].text_item).map(attempt => attempt.client_id),
  }
}

it('shows progress without resend or review instructions while a mixed reply is active', async () => {
  runtime.sessionStore.set(chat, 'media-session', home)
  await writeFile(join(home, 'doc.pdf'), 'original')
  const receipt = Promise.withResolvers<Response>()
  replies.push(receipt.promise)
  await runtime.handleServerMessage(chat, { type: 'content_delta', text: 'intro [文件](doc.pdf)' })
  const sending = runtime.handleServerMessage(chat, { type: 'message_complete' })
  const journal = new WechatDeliveryJournal('fixture-account')
  try {
    await eventually(() => attempts.length === 1)
    const batch = journal.list(chat, 'media-session')[0]!
    for (const query of ['/delivery', '/delivery ' + batch.id, '/channel']) {
      const status = await command(query)
      expect(status).toContain(batch.id)
      expect(status).not.toMatch(/\/send|\/retry|\/delivery mark|重新确认|可补发|待核对/)
      expect(status).toContain('正在发送')
    }
    expect(replyTransfers()).toEqual({ tickets: 0, uploads: 0, submissions: [] })
  } finally {
    receipt.resolve(Response.json({ ret: 0 }))
    await sending
  }
  const batch = journal.list(chat, 'media-session')[0]!
  expect(replyTransfers()).toEqual({ tickets: 1, uploads: 1, submissions: [batch.items[1]!.clientId] })
  expect(await command('/delivery')).toContain('已确认 2')
})

it.each([
  ['getuploadurl', 'revoked'],
  ['getuploadurl', 'session'],
  ['upload', 'revoked'],
  ['upload', 'project'],
  ['upload', 'rebound'],
] as const)('stops a reply after waiting for %s if access changes (%s)', async (endpoint, change) => {
  runtime.sessionStore.set(chat, 'media-session', home)
  await writeFile(join(home, 'doc.pdf'), 'original')
  const transport = globalThis.fetch
  const held = Promise.withResolvers<void>()
  let waiting = false
  globalThis.fetch = (async (input, init) => {
    const response = await transport(input, init)
    if (new URL(String(input)).pathname.endsWith('/' + endpoint)) {
      waiting = true
      await held.promise
    }
    return response
  }) as typeof fetch
  await runtime.handleServerMessage(chat, { type: 'content_delta', text: '[文件](doc.pdf) tail' })
  const sending = runtime.handleServerMessage(chat, { type: 'message_complete' })
  try {
    await eventually(() => waiting)
    if (change === 'revoked') await writeFile(join(home, 'adapters.json'), '{}')
    if (change === 'session') runtime.sessionStore.set(chat, 'other', home)
    if (change === 'project') runtime.sessionStore.set(chat, 'media-session', await mkdtemp(join(home, 'other-')))
    if (change === 'rebound') runtime.sessionStore.set(chat, 'media-session', home)
  } finally {
    held.resolve()
    await sending
    globalThis.fetch = transport
  }
  expect(replyTransfers()).toEqual({ tickets: 1, uploads: endpoint === 'upload' ? 1 : 0, submissions: [] })
  expect(attempts).toHaveLength(0)
  const [batch] = new WechatDeliveryJournal('fixture-account').list(chat, 'media-session')
  expect(batch!.items.map(item => item.state)).toEqual(['prepared', 'prepared'])
})

it.each([
  ['attachment', 'revocation'],
  ['report', 'revocation'],
  ['report', 'clear'],
] as const)('stops context fallback for a reply %s after %s', async (stage, change) => {
  runtime.sessionStore.set(chat, 'media-session', home)
  await writeFile(join(home, 'doc.pdf'), 'original')
  await setContext()
  const held = Promise.withResolvers<Response>()
  if (stage === 'report') replies.push(Response.json({ ret: 42 }))
  replies.push(held.promise)
  await runtime.handleServerMessage(chat, { type: 'content_delta', text: '[文件](doc.pdf)' })
  const sending = runtime.handleServerMessage(chat, { type: 'message_complete' })
  const expected = stage === 'report' ? 2 : 1
  try {
    await eventually(() => attempts.length === expected)
    expect(attempts.at(-1)?.context_token).toBe('fixture-context')
    if (change === 'clear') runtime.clearTransientChatState(chat)
    else await writeFile(join(home, 'adapters.json'), '{}')
  } finally {
    held.resolve(Response.json({ ret: -14 }))
    await sending
  }
  expect(attempts).toHaveLength(expected)
  const [batch] = new WechatDeliveryJournal('fixture-account').list(chat, 'media-session')
  expect(batch!.items[0]!.state).toBe(stage === 'report' ? 'rejected' : 'unknown')
})

it.each(['text', 'file'])('pins a later file before the first %s receipt and skips a same-length swap', async first => {
  runtime.sessionStore.set(chat, 'media-session', home)
  await writeFile(join(home, 'first.pdf'), 'first')
  const path = join(home, 'doc.pdf')
  await writeFile(path, 'original')
  const receipt = Promise.withResolvers<Response>()
  replies.push(receipt.promise)
  const prefix = first === 'text' ? 'intro' : '[前件](first.pdf)'
  await runtime.handleServerMessage(chat, { type: 'content_delta', text: prefix + ' [后件](doc.pdf) tail' })
  const sending = runtime.handleServerMessage(chat, { type: 'message_complete' })
  const journal = new WechatDeliveryJournal('fixture-account')
  try {
    await eventually(() => attempts.length === 1)
    expect(journal.list(chat, 'media-session')[0]!.items[1]).toMatchObject({
      state: 'prepared', payload: { digest: createHash('sha256').update('original').digest('hex') },
    })
    await writeFile(path, 'modified')
  } finally {
    receipt.resolve(Response.json({ ret: 0 }))
    await sending
  }
  const batch = journal.list(chat, 'media-session')[0]!
  const count = first === 'file' ? 1 : 0
  expect(replyTransfers()).toEqual({
    tickets: count, uploads: count, submissions: first === 'file' ? [batch.items[0]!.clientId] : [],
  })
  expect(batch.items.map(item => item.state)).toEqual(['confirmed', 'skipped', 'confirmed'])
  expect(attempts.slice(0, 2).map(item => item.client_id)).toEqual([batch.items[0]!.clientId, batch.items[2]!.clientId])
  expect(attempts[1]?.item_list[0].text_item.text).toBe('tail')
})

it('retains an interrupted reply upload past the history limit until it is delivered', async () => {
  const batch = await interruptReplyAt('upload')
  const journal = new WechatDeliveryJournal('fixture-account')
  const fillHistory = () => {
    for (let count = 0; count < 20; count++) {
      journal.save(chat, createBatch('media-session', [{ clientId: String(sequence++), state: 'confirmed' }]))
    }
  }
  fillHistory()
  await restart()
  expect(await command('/delivery pending')).toContain(batch.id)
  expect(replyTransfers()).toEqual({ tickets: 0, uploads: 0, submissions: [] })
  expect(await command('/retry ' + batch.id)).toContain('已确认 1')
  await command('/retry ' + batch.id)
  expect(replyTransfers()).toEqual({ tickets: 1, uploads: 1, submissions: [batch.items[0]!.clientId] })
  fillHistory()
  expect(await command('/delivery ' + batch.id)).toContain('暂无')
})

it('blocks a same-length replacement after a reply upload is interrupted in another process', async () => {
  const batch = await interruptReplyAt('upload')
  await writeFile(join(home, 'doc.pdf'), 'modified')
  await restart()
  const status = await command('/retry ' + batch.id + ' 1')
  expect(replyTransfers()).toEqual({ tickets: 0, uploads: 0, submissions: [] })
  expect(status).toContain('跳过 1')
})

it.each(['getuploadurl', 'upload'] as const)('preserves the reply at %s and retries once after project access returns', async endpoint => {
  const batch = await interruptReplyAt(endpoint)
  expect(batch.items[0]).toMatchObject({
    state: 'prepared', payload: { digest: createHash('sha256').update('original').digest('hex') },
  })
  process.env.ADAPTER_ALLOWED_PROJECT_ROOTS = await mkdtemp(join(home, 'other-'))
  await restart()
  const retry = '/retry ' + batch.id
  expect(await command(retry)).toContain('范围')
  expect(replyTransfers()).toEqual({ tickets: 0, uploads: 0, submissions: [] })
  expect(new WechatDeliveryJournal('fixture-account').list(chat, 'media-session')).toEqual([batch])
  process.env.ADAPTER_ALLOWED_PROJECT_ROOTS = home
  await restart()
  expect(replyTransfers()).toEqual({ tickets: 0, uploads: 0, submissions: [] })
  expect(await command(retry)).toContain('已确认 1')
  await command(retry)
  expect(replyTransfers()).toEqual({ tickets: 1, uploads: 1, submissions: [batch.items[0]!.clientId] })
})

it('locks an interrupted reply submission even after a manual missing report', async () => {
  const batch = await interruptReplyAt('sendmessage')
  expect(batch.items[0]!.state).toBe('unknown')
  await restart()
  expect(await command('/retry ' + batch.id)).toContain('待核对第 1 项')
  expect(await command('/delivery mark ' + batch.id + ' 1 missing')).toContain('未收到')
  expect(await command('/retry ' + batch.id)).toContain('未知项已锁定')
  expect(replyTransfers()).toEqual({ tickets: 0, uploads: 0, submissions: [] })
})

it('requires fresh confirmation for old reply files without a digest while retrying other items', async () => {
  runtime.sessionStore.set(chat, 'media-session', home)
  await writeFile(join(home, 'doc.pdf'), 'modified')
  const file = await deliveryFile()
  const payload = { kind: 'media', source: 'doc.pdf', image: false } as const
  const items: WechatDeliveryItem[] = [
    { clientId: 'first', state: 'prepared', payload },
    { clientId: 'second', state: 'rejected', payload },
    ...textItems('retry this text'),
  ]
  await writeFile(file, JSON.stringify({ version: 1, batches: [{ id: 'legacy', sessionId: 'media-session', revision: 1, items }] }))
  await restart()
  const report = await command('/retry legacy 1')
  expect(replyTransfers()).toEqual({ tickets: 0, uploads: 0, submissions: [] })
  expect(report).toContain('重新确认')
  expect(report).not.toContain('doc.pdf')
  const pending = await command('/delivery pending')
  expect(pending).toContain('需重新确认第 1、2 项')
  expect(pending).toContain('可补发第 3 项')
  expect(await command('/retry legacy')).not.toContain('可补发')
  expect(attempts.filter(item => item.item_list[0].text_item?.text === 'retry this text')).toHaveLength(1)
  expect(replyTransfers()).toEqual({ tickets: 0, uploads: 0, submissions: [] })
  const [saved] = new WechatDeliveryJournal('fixture-account').list(chat, 'media-session')
  expect(saved!.items.slice(0, 2)).toEqual(items.slice(0, 2))
  await command('/send doc.pdf')
  await waitForTransfer()
  expect(uploads).toHaveLength(1)
  expect(await command('/delivery')).toContain('已确认 1')
})

it('retries a rejected inline image using the bytes already in the reply', async () => {
  runtime.sessionStore.set(chat, 'media-session', home)
  replies.push(Response.json({ ret: 42 }))
  await runtime.handleServerMessage(chat, { type: 'content_delta', text: '![图](data:image/png;base64,YWJj)' })
  await runtime.handleServerMessage(chat, { type: 'message_complete' })
  await restart()
  expect(await command('/retry')).toContain('已确认 1')
  expect(uploads).toHaveLength(2)
  expect(uploadRequests[1]!.rawfilemd5).toBe(uploadRequests[0]!.rawfilemd5)
})

it('blocks an attachment retry after project access narrows and preserves it for renewed access', async () => {
  const original = await mkdtemp(join(home, 'private-'))
  const allowed = await mkdtemp(join(home, 'allowed-'))
  runtime.sessionStore.set(chat, 'media-session', original)
  await writeFile(join(original, 'doc.pdf'), 'original')
  replies.push(Response.json({ ret: 42 }))
  await runtime.handleServerMessage(chat, { type: 'content_delta', text: '[文件](doc.pdf)' })
  await runtime.handleServerMessage(chat, { type: 'message_complete' })
  const journal = new WechatDeliveryJournal('fixture-account')
  const before = journal.list(chat, 'media-session')
  const retry = '/retry ' + before[0]!.id + ' 1'
  expect(uploads).toHaveLength(1)
  process.env.ADAPTER_ALLOWED_PROJECT_ROOTS = allowed
  await restart()
  const hidden = await command('/delivery pending')
  expect(hidden).not.toContain(before[0]!.id)
  expect(hidden).toContain('范围')
  const channel = await command('/channel')
  expect(channel).toContain('微信通道在线')
  expect(channel).not.toContain(before[0]!.id)
  const denied = await command(retry)
  expect(uploadRequests).toHaveLength(1)
  expect(uploads).toHaveLength(1)
  expect(denied).toContain('范围')
  expect(denied).not.toContain(original)
  expect(journal.list(chat, 'media-session')).toEqual(before)
  process.env.ADAPTER_ALLOWED_PROJECT_ROOTS = original
  await restart()
  expect(await command('/delivery pending')).toContain(before[0]!.id)
  expect(await command(retry)).toContain('已确认 1')
  expect(uploads).toHaveLength(2)
})

it('keeps a pinned reply on temporary read failure and retries the remaining items in order', async () => {
  runtime.sessionStore.set(chat, 'media-session', home)
  await writeFile(join(home, 'doc.pdf'), 'original')
  replies.push(Response.json({ ret: 42 }), Response.json({ ret: 42 }))
  await runtime.handleServerMessage(chat, { type: 'content_delta', text: '[文件](doc.pdf) tail' })
  await runtime.handleServerMessage(chat, { type: 'message_complete' })
  const journal = new WechatDeliveryJournal('fixture-account')
  const batch = journal.list(chat, 'media-session')[0]!
  const retry = '/retry ' + batch.id
  const read = spyOn(outbound, 'loadWechatUpload').mockRejectedValueOnce(Object.assign(Error('read failed'), { code: 'EIO' }))
  try {
    const status = await command(retry)
    expect(read).toHaveBeenCalledTimes(1)
    expect(status).toContain('可补发第 1 项')
    expect(status).toContain('已确认 1')
    expect(status).not.toContain('doc.pdf')
  } finally {
    read.mockRestore()
  }
  expect(journal.list(chat, 'media-session')[0]!.items[0]).toEqual(batch.items[0])
  expect(replyTransfers()).toEqual({ tickets: 1, uploads: 1, submissions: [batch.items[0]!.clientId] })
  await restart()
  expect(await command(retry)).toContain('已确认 2')
  await command(retry)
  const id = batch.items[0]!.clientId
  expect(replyTransfers()).toEqual({ tickets: 2, uploads: 2, submissions: [id, id] })
  expect(attempts.filter(item => item.item_list[0].text_item?.text === 'tail')).toHaveLength(2)
})

it('retains a prepared reply while its pinned file is unavailable and rechecks its bytes on retry', async () => {
  const batch = await interruptReplyAt('getuploadurl')
  const retry = '/retry ' + batch.id
  const path = join(home, 'doc.pdf')
  await rm(path)
  expect(await command(retry)).toContain('可补发第 1 项')
  expect(new WechatDeliveryJournal('fixture-account').list(chat, 'media-session')).toEqual([batch])
  await writeFile(path, 'modified')
  expect(await command(retry)).toContain('跳过 1')
  expect(replyTransfers()).toEqual({ tickets: 0, uploads: 0, submissions: [] })
})

it('never resends different local bytes after a rejected attachment or leaks the path in a notice', async () => {
  runtime.sessionStore.set(chat, 'media-session', home)
  const file = join(home, 'doc.pdf')
  await writeFile(file, 'original')
  replies.push(Response.json({ ret: 42 }))
  await runtime.handleServerMessage(chat, { type: 'content_delta', text: '[文件](doc.pdf)' })
  await runtime.handleServerMessage(chat, { type: 'message_complete' })
  expect(uploads).toHaveLength(1)
  await writeFile(file, 'modified')
  await restart()
  expect(await command('/retry')).toContain('跳过 1')
  expect(uploads).toHaveLength(1)
  expect(JSON.stringify(attempts)).not.toContain(home)
})

it('retries only the selected rejected file after restart without sending another model request', async () => {
  runtime.sessionStore.set(chat, 'media-session', home)
  const files = ['confirmed.pdf', 'other.pdf', 'selected.pdf', 'unknown.pdf']
  for (const name of files) await writeFile(join(home, name), name)
  const text = files.map(name => `[${name}](${name})`).join('\n')
  replies.push(Response.json({ ret: 0 }), Response.json({ ret: 42 }), Response.json({ ret: 42 }), new Error('lost'))
  await runtime.handleServerMessage(chat, { type: 'content_delta', text })
  await runtime.handleServerMessage(chat, { type: 'message_complete' })
  await restart()

  const journal = new WechatDeliveryJournal('fixture-account')
  const batch = journal.list(chat, 'media-session')[0]!
  expect(batch.items.map(item => item.state)).toEqual(['confirmed', 'rejected', 'rejected', 'unknown'])
  const ids = batch.items.map(item => item.clientId)
  const open = spyOn(runtime.bridge, 'isSessionOpen').mockReturnValue(true)
  const send = spyOn(runtime.bridge, 'sendUserMessage').mockReturnValue(false)
  try {
    const retry = `/retry ${batch.id} 3`
    const report = await command(retry)
    expect(report).toContain('可补发第 2 项')
    expect(report).toContain('待核对第 4 项')
    await command(retry)
    expect(send).not.toHaveBeenCalled()
    expect(replyTransfers()).toEqual({ tickets: 5, uploads: 5, submissions: [...ids, ids[2]] })
    expect(uploadRequests[4]!.rawfilemd5).toBe(uploadRequests[2]!.rawfilemd5)
    expect(journal.list(chat, 'media-session')[0]!.items.map(item => item.state))
      .toEqual(['confirmed', 'rejected', 'confirmed', 'unknown'])
  } finally {
    send.mockRestore()
    open.mockRestore()
  }
})

it('reports a partial reply and retries only rejected chunks across restarts and account changes', async () => {
  runtime.sessionStore.set(chat, 'fixture-session', home)
  replies.push(Response.json({ ret: 0 }), Response.json({ ret: 42 }), new Error('lost'))
  await runtime.handleServerMessage(chat, { type: 'content_delta', text: 'X'.repeat(7200) })
  await runtime.handleServerMessage(chat, { type: 'message_complete' })
  await restart('other')
  expect(await command('/delivery')).toContain('暂无')
  await restart()
  const status = await command('/delivery')
  expect(status).toContain('已确认 1')
  expect(status).toContain('明确拒绝 1')
  expect(status).toContain('未知 1')
  const batchId = status.match(/批次 ([\w-]+)/)?.[1]
  expect(batchId).toBeTruthy()
  expect(await command('/retry ' + batchId)).toContain('已确认 2')
  expect(await command('/retry ' + batchId)).toContain('未知 1')
  const body = attempts.filter(a => a.item_list[0]?.text_item?.text?.startsWith('X'))
  expect(body).toHaveLength(4)
  expect(body[3]).toEqual(body[1])
  expect(await command('/channel')).toContain('微信')
})

it('uploads safe local images and documents with stable item IDs and skips remote or escaped targets', async () => {
  runtime.sessionStore.set(chat, 'media-session', home)
  await writeFile(join(home, 'test.png'), 'fixture-image')
  await writeFile(join(home, 'doc.pdf'), 'fixture-doc')
  await runtime.handleServerMessage(chat, { type: 'content_delta', text: '![图](test.' })
  await runtime.handleServerMessage(chat, { type: 'content_delta', text: 'png)\n[附件](doc.pdf)\n![remote](https://invalid.invalid/a.png)\n![escape](../secret.png)' })
  await runtime.handleServerMessage(chat, { type: 'message_complete' })
  expect(uploads).toHaveLength(2)
  expect(uploadRequests.map(request => request.media_type)).toEqual([1, 3])
  expect(uploadRequests.map(request => request.to_user_id)).toEqual([chat, chat])
  const plain = uploads.map((data, i) => {
    const decipher = createDecipheriv('aes-128-ecb', Buffer.from(String(uploadRequests[i]!.aeskey), 'hex'), null)
    return Buffer.concat([decipher.update(data), decipher.final()]).toString()
  })
  expect(plain).toEqual(['fixture-image', 'fixture-doc'])
  const media = attempts.filter(a => !a.item_list[0]?.text_item)
  expect(media[0]?.item_list[0]).toMatchObject({ type: 2, image_item: { media: { encrypt_query_param: 'uploaded-handle' } } })
  expect(media[1]?.item_list[0]).toMatchObject({ type: 4, file_item: { file_name: 'doc.pdf', len: '11' } })
  expect(new Set(media.map(item => item.client_id)).size).toBe(2)
  expect(JSON.stringify(attempts)).not.toContain('secret.png')
  expect(JSON.stringify(attempts)).toContain('跳过')
})

it('retries a rejected first chunk once on concurrent replay, retaining one pending approval', async () => {
  const first = Promise.withResolvers<Response>()
  replies.push(first.promise)
  const sending = runtime.handleServerMessage(chat, request)
  await runtime.handleServerMessage(chat, request)
  first.resolve(Response.json({ ret: 42 }))
  await expect(sending).rejects.toThrow('returned 42')
  expect(attempts).toHaveLength(1)
  await runtime.handleServerMessage(chat, snapshot)
  await Promise.all([runtime.handleServerMessage(chat, request), runtime.handleServerMessage(chat, request)])
  await runtime.handleServerMessage(chat, request)
  expect(attempts).toHaveLength(2)
  expect(attempts[1]).toEqual(attempts[0])
  expect(runtime.getRuntimeState(chat).pendingPermissionCount).toBe(1)
})

it('resumes a partially delivered approval at the rejected chunk with its original client ID', async () => {
  replies.push(Response.json({ ret: 0 }), Response.json({ errcode: 42 }))
  await expect(runtime.handleServerMessage(chat, longRequest)).rejects.toThrow('returned 42')
  await runtime.handleServerMessage(chat, longRequest)
  await runtime.handleServerMessage(chat, longRequest)
  expect(attempts).toHaveLength(3)
  expect(attempts[0]!.item_list[0].text_item.text).toContain('[approval]')
  expect(attempts[1]!.item_list[0].text_item.text).toContain('/allow approval')
  expect(attempts[0]!.client_id).not.toBe(attempts[1]!.client_id)
  expect(attempts[2]).toEqual(attempts[1])
  expect(runtime.getRuntimeState(chat).pendingPermissionCount).toBe(1)
})

it('keeps one client ID across explicit context rejection, fallback and server replay', async () => {
  await setContext()
  replies.push(Response.json({ ret: -14 }), Response.json({ ret: 0, errcode: 42 }))
  await expect(runtime.handleServerMessage(chat, request)).rejects.toThrow('returned 42')
  await runtime.handleServerMessage(chat, request)
  await runtime.handleServerMessage(chat, request)
  expect(attempts).toHaveLength(3)
  expect(attempts[0]!.context_token).toBe('fixture-context')
  expect(attempts[1]!.context_token).toBeUndefined()
  expect(new Set(attempts.map(msg => msg.client_id)).size).toBe(1)
})

it('locks an approval after a malformed context fallback receipt, even across restart and /retry', async () => {
  await setContext()
  replies.push(Response.json({ ret: 0, errcode: -14 }), Response.json({ ret: 0, errcode: '40001' }))
  await expect(runtime.handleServerMessage(chat, request)).rejects.toThrow('invalid receipt')
  expect(attempts).toHaveLength(2)
  expect(attempts[0]!.context_token).toBe('fixture-context')
  expect(attempts[1]!.context_token).toBeUndefined()
  expect(attempts[1]!.client_id).toBe(attempts[0]!.client_id)

  await restart()
  await runtime.handleServerMessage(chat, snapshot)
  await runtime.handleServerMessage(chat, request)
  expect(await command('/delivery')).toContain('已确认 0，明确拒绝 0，未知 1')
  expect(await command('/retry')).toContain('审批投递状态待核对')
  expect(approvalRecipients(request.requestId)).toEqual([chat, chat])
})

it.each([
  ['disconnect', new Error('connection lost')],
  ['gateway failure', new Response('unavailable', { status: 503 })],
  ['empty body', new Response('')],
  ['malformed body', new Response('{')],
  ['missing receipt', Response.json({})],
  ['invalid code', Response.json({ ret: '0' })],
] as const)('keeps an unknown delivery deduplicated after %s, even with context', async (_, reply) => {
  await setContext()
  replies.push(reply)
  await expect(runtime.handleServerMessage(chat, request)).rejects.toThrow()
  await runtime.handleServerMessage(chat, snapshot)
  await runtime.handleServerMessage(chat, request)
  expect(attempts).toHaveLength(1)
  expect(runtime.getRuntimeState(chat).pendingPermissionCount).toBe(1)
})

it('never resends an acknowledged prefix or an uncertain tail', async () => {
  await setContext()
  replies.push(Response.json({ ret: 0 }), new Error('connection lost'))
  await expect(runtime.handleServerMessage(chat, longRequest)).rejects.toThrow('connection lost')
  await runtime.handleServerMessage(chat, longRequest)
  expect(attempts).toHaveLength(2)
  expect(runtime.getRuntimeState(chat).pendingPermissionCount).toBe(1)
})

it('prompts once after snapshot restoration and isolates identical request IDs by chat', async () => {
  await runtime.handleServerMessage(chat, snapshot)
  await runtime.handleServerMessage(chat, request)
  await runtime.handleServerMessage(chat, { ...request, autoAnswerDeadline: 12345 })
  await runtime.handleServerMessage('other-chat', request)
  expect(attempts.map(msg => msg.to_user_id)).toEqual([chat])
  await writeFile(join(home, 'adapters.json'), JSON.stringify({ wechat: { allowedUsers: [chat, 'other-chat'] } }))
  await runtime.handleServerMessage('other-chat', request)
  expect(attempts.map(msg => msg.to_user_id)).toEqual([chat, 'other-chat'])
  expect(runtime.getRuntimeState(chat).pendingPermissionCount).toBe(1)
})

it.each(['允许一次', '2', '/always approval', '/deny approval'])(
  'WeChat never applies queued %s to a replacement approval with the same request ID', async text => {
    const peer = new WechatPeer()
    const socket = spyOn(sockets as unknown as { default: () => WechatPeer }, 'default').mockReturnValue(peer)
    Object.assign(socket, { OPEN: 1, CLOSED: 3 })
    try {
      runtime.sessionStore.set(chat, 'fixture', home)
      runtime.bridge.connectSession(chat, 'fixture')
      runtime.bridge.onServerMessage(chat, msg => runtime.handleServerMessage(chat, msg))
      await peer.receive({ ...request, requestInstanceId: 'original' })
      const hold = Promise.withResolvers<void>()
      const previous = enqueue(chat, () => hold.promise)
      const queued = command(text)
      const next = { ...request, requestInstanceId: 'replacement', toolName: 'Write' }
      try {
        await peer.receive(next, snapshot, next)
      } finally {
        hold.resolve()
        await Promise.all([previous, queued])
      }
      expect(peer.sent).toEqual([])
      expect(attempts.map(message => message.item_list[0].text_item.text)).toEqual([
        expect.stringContaining('Read'), expect.stringContaining('Write'), expect.stringContaining('未找到待确认'),
      ])
      expect(runtime.getRuntimeState(chat).pendingPermissionCount).toBe(1)
      await command('/always approval')
      await command('3')
      expect(peer.sent).toEqual([{
        type: 'permission_response', requestId: 'approval', requestInstanceId: 'replacement', allowed: true, rule: 'always',
      }])
    } finally {
      runtime.bridge.destroy()
      socket.mockRestore()
    }
  },
)

it('suppresses a retry while the decision is submitted and forgets the notice on settlement', async () => {
  replies.push(Response.json({ ret: 42 }))
  await expect(runtime.handleServerMessage(chat, request)).rejects.toThrow('returned 42')
  const submit = spyOn(runtime.bridge, 'sendPermissionResponse').mockReturnValue(true)
  try {
    await runtime.routeUserMessage({ message_id: 2, from_user_id: chat, item_list: [{ type: 1, text_item: { text: '1' } }] })
    await enqueue(chat, async () => {})
    expect(submit).toHaveBeenCalledWith(chat, request.requestId, true, undefined)
    await runtime.handleServerMessage(chat, request)
    expect(attempts).toHaveLength(2)
    await runtime.handleServerMessage(chat, { ...snapshot, toolRequestIds: [] })
    expect(runtime.getRuntimeState(chat).pendingPermissionCount).toBe(0)
    await runtime.handleServerMessage(chat, request)
    expect(attempts.at(-1)!.item_list[0].text_item.text).toContain('[approval]')
    expect(attempts.at(-1)!.client_id).not.toBe(attempts[0]!.client_id)
    expect(submit).toHaveBeenCalledTimes(1)
  } finally {
    submit.mockRestore()
  }
})

it('stops an in-flight batch when the binding clears and lets a new binding reuse the ID', async () => {
  const first = Promise.withResolvers<Response>()
  replies.push(first.promise)
  const sending = runtime.handleServerMessage(chat, longRequest)
  runtime.clearTransientChatState(chat)
  await runtime.handleServerMessage(chat, request)
  first.resolve(Response.json({ ret: 0 }))
  await sending
  await runtime.handleServerMessage(chat, request)
  expect(attempts).toHaveLength(2)
  expect(attempts[1]!.item_list[0].text_item.text).toContain('Read')
  expect(runtime.getRuntimeState(chat).pendingPermissionCount).toBe(1)
})
