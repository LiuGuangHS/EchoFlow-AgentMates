import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test'
import { mkdtemp, readFile, readdir, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { enqueue } from '../../common/chat-queue.js'
import { createDecipheriv } from 'node:crypto'
import { getEchoFlowInternalDir } from '../../../src/utils/echoFlowConfigRoot.js'
import { createBatch, textItems, WechatDeliveryJournal } from '../delivery.js'
import { makeWav } from '../../../src/server/services/voice/__tests__/fakeProvider.js'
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

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'wechat-approval-'))
  const env = {
    PATH: home,
    HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: home,
    ADAPTER_DEFAULT_PROJECT_DIR: home, ADAPTER_ALLOWED_PROJECT_ROOTS: home, ADAPTER_SERVER_URL: 'ws://fixture.invalid',
    WECHAT_ACCOUNT_ID: 'fixture-account', WECHAT_BOT_TOKEN: 'fixture-token', WECHAT_BASE_URL: base,
    ECHOFLOW_LOCAL_ACCESS_TOKEN: '',
  }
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
async function command(text: string) {
  await runtime.routeUserMessage({ message_id: sequence++, from_user_id: chat, item_list: [{ type: 1, text_item: { text } }] })
  await enqueue(chat, async () => {})
  return attempts.at(-1)?.item_list[0]?.text_item?.text ?? ''
}

async function restart(account = 'fixture-account') {
  runtime.typingController.destroy()
  runtime.bridge.destroy()
  runtime.dedup.destroy()
  process.env.WECHAT_ACCOUNT_ID = account
  runtime = await import(`../runtime.ts?fixture=${encodeURIComponent(home)}-${sequence++}`)
}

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

async function videoInput() {
  await runtime.routeUserMessage({
    message_id: sequence++, from_user_id: chat, item_list: [
      { type: 1, text_item: { text: '描述画面' } },
      { type: 5, video_item: { media: { encrypt_query_param: 'video-ticket' } } },
    ],
  })
}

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

it.each(['message_complete', 'idle', 'snapshot'])('silences a stopped WeChat reply through %s and speaks the next reply', async end => {
  runtime.sessionStore.set(chat, 'session', home)
  spyOn(runtime.bridge, 'isSessionOpen').mockReturnValue(true)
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
  runtime.sessionStore.set(chat, 'session', home)
  spyOn(runtime.bridge, 'isSessionOpen').mockReturnValue(true)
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
  expect(attempts.map(msg => msg.to_user_id)).toEqual([chat, 'other-chat'])
  expect(runtime.getRuntimeState(chat).pendingPermissionCount).toBe(1)
})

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
