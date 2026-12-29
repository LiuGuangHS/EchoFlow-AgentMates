import { afterEach, describe, expect, it } from 'bun:test'
import {
  buildClientVersion, cancelAllWechatLogins, extractWechatText, getWechatUpdates, pollWechatLoginWithQr,
  sendWechatText, sendWechatTyping, startWechatLoginWithQr, type WechatQrPollResult,
} from '../protocol.js'
import { collectWechatMediaCandidates, WechatMediaService } from '../media.js'
import { AttachmentStore } from '../../common/attachment/attachment-store.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createCipheriv } from 'node:crypto'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('WeChat QR binding', () => {
  afterEach(cancelAllWechatLogins)

  function qr(code: string) {
    return Response.json({ qrcode: code, qrcode_img_content: `https://fixture.invalid/${code}` })
  }

  function mockQrRequests(...responses: Array<Response | Promise<Response>>) {
    const requests: Array<{ url: URL; signal?: AbortSignal | null }> = []
    globalThis.fetch = (async (input, init) => {
      requests.push({ url: new URL(String(input)), signal: init?.signal })
      const response = responses.shift()
      if (!response) throw Error('Unexpected QR request')
      return response
    }) as typeof fetch
    return requests
  }

  it('does not overwrite a replacement account when the previous scan confirms late', async () => {
    const late = Promise.withResolvers<Response>()
    const requests = mockQrRequests(qr('old'), late.promise, qr('new'),
      Response.json({ status: 'confirmed', ilink_bot_id: 'new', bot_token: 'fixture-new' }))
    const saved: WechatQrPollResult[] = []
    const poll = (sessionKey: string) => pollWechatLoginWithQr({
      sessionKey, onSuccess: async credentials => { saved.push(credentials) },
    })
    const old = await startWechatLoginWithQr({ force: true })
    const pending = poll(old.sessionKey)
    try {
      const replacement = await startWechatLoginWithQr({ force: true })
      expect(replacement.sessionKey).not.toBe(old.sessionKey)
      expect(await poll(replacement.sessionKey)).toMatchObject({ connected: true, accountId: 'new' })
    } finally {
      late.resolve(Response.json({ status: 'confirmed', ilink_bot_id: 'old', bot_token: 'fixture-old' }))
      await pending
    }
    expect(saved.map(result => result.accountId)).toEqual(['new'])
    expect(await pending).toMatchObject({ connected: false, status: 'not_started' })
    expect(requests[1]!.signal?.aborted).toBe(true)
    expect(await poll(old.sessionKey)).toMatchObject({ connected: false, status: 'not_started' })
    expect(requests).toHaveLength(4)
  })

  it('keeps the redirected gateway across an outage and commits a concurrent confirmation only once', async () => {
    const requests = mockQrRequests(
      qr('scan+/='),
      Response.json({ status: 'scaned_but_redirect', redirect_host: 'gateway.fixture.invalid' }),
      new Response('unavailable', { status: 503 }),
      Response.json({ status: 'scaned' }),
      Response.json({ status: 'confirmed', ilink_bot_id: 'bot', ilink_user_id: 'owner', bot_token: 'fixture-token' }),
    )
    const { sessionKey, qrcodeUrl } = await startWechatLoginWithQr({ force: true })
    const saved: WechatQrPollResult[] = []
    const poll = () => pollWechatLoginWithQr({ sessionKey, onSuccess: async result => { saved.push(result) } })
    expect(await poll()).toMatchObject({ connected: false, status: 'scaned_but_redirect' })
    expect(await poll()).toMatchObject({ connected: false, status: 'wait' })
    expect(await startWechatLoginWithQr({ sessionKey })).toMatchObject({ qrcodeUrl, sessionKey })
    expect(await poll()).toMatchObject({ connected: false, status: 'scaned' })
    expect(saved).toHaveLength(0)
    const [confirmed, concurrent] = await Promise.all([poll(), poll()])
    expect(concurrent).toMatchObject({ connected: false, status: 'scaned' })
    expect(confirmed).toMatchObject({
      connected: true, status: 'confirmed', accountId: 'bot', userId: 'owner',
      botToken: 'fixture-token', baseUrl: 'https://gateway.fixture.invalid',
    })
    expect(await poll()).toMatchObject({ connected: false, status: 'not_started' })
    expect(saved).toEqual([confirmed])
    expect(requests).toHaveLength(5)
    for (const { url } of requests.slice(2)) {
      expect(url.origin + url.pathname).toBe('https://gateway.fixture.invalid/ilink/bot/get_qrcode_status')
      expect(url.searchParams.get('qrcode')).toBe('scan+/=')
    }
  })

  it('cancels the unfinished confirmation body on unbind instead of resuming the poll', async () => {
    const reading = Promise.withResolvers<void>()
    let cancelled = false
    const body = new ReadableStream({
      pull() { reading.resolve() },
      cancel() { cancelled = true },
    }, { highWaterMark: 0 })
    const requests = mockQrRequests(qr('pending'), new Response(body))
    const { sessionKey } = await startWechatLoginWithQr({ force: true })
    const pending = pollWechatLoginWithQr({ sessionKey })
    await reading.promise
    cancelAllWechatLogins()
    expect(await pending).toMatchObject({ connected: false, status: 'not_started' })
    expect(cancelled).toBe(true)
    expect(await pollWechatLoginWithQr({ sessionKey })).toMatchObject({ connected: false, status: 'not_started' })
    expect(requests).toHaveLength(2)
  })

  it.each([
    { status: 'expired' },
    { status: 'confirmed', bot_token: 'fixture-incomplete' },
  ])('retires an unusable QR result without saving credentials: %j', async receipt => {
    const requests = mockQrRequests(qr('invalid'), Response.json(receipt))
    const { sessionKey } = await startWechatLoginWithQr({ force: true })
    const saved: WechatQrPollResult[] = []
    const poll = () => pollWechatLoginWithQr({ sessionKey, onSuccess: async result => { saved.push(result) } })
    const result = await poll()
    expect(result).toMatchObject({ connected: false, status: receipt.status })
    expect(result.botToken).toBeUndefined()
    expect(await poll()).toMatchObject({ connected: false, status: 'not_started' })
    expect(saved).toHaveLength(0)
    expect(requests).toHaveLength(2)
  })
})

describe('WeChat protocol helpers', () => {
  it('uses the encoded CDN parameter and the original media key for quoted images, videos and files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wechat-cdn-'))
    try {
      const key = Buffer.alloc(16, 12)
      const cipher = createCipheriv('aes-128-ecb', key, null)
      const encrypted = Buffer.concat([cipher.update('sample'), cipher.final()])
      const media = { encrypt_query_param: 'abc+/=xyz', aes_key: key.toString('base64') }
      const image = { type: 2, image_item: { media, aeskey: key.toString('hex') } }
      const candidates = collectWechatMediaCandidates([
        image, { type: 1, ref_msg: { message_item: image } }, { type: 5, video_item: { media } },
        { type: 4, file_item: { media, file_name: 'sample.txt' } },
      ])
      expect(candidates.map(c => c.kind)).toEqual(['image', 'file', 'file'])
      expect(collectWechatMediaCandidates([{ type: 1, ref_msg: { message_item: image } }])).toHaveLength(1)
      globalThis.fetch = (async input => {
        const url = new URL(String(input))
        expect(url.origin + url.pathname).toBe('https://novac2c.cdn.weixin.qq.com/c2c/download')
        expect(url.searchParams.get('encrypted_query_param')).toBe('abc+/=xyz')
        return new Response(encrypted)
      }) as typeof fetch
      const service = new WechatMediaService(new AttachmentStore({ root }))
      for (const candidate of candidates) expect((await service.downloadCandidate(candidate, 's')).buffer.toString()).toBe('sample')
      await expect(service.downloadCandidate({ ...candidates[0]!, url: 'http://127.0.0.1/private' }, 's')).rejects.toThrow(/CDN/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('cancels a stalled send receipt even after the HTTP headers arrived', async () => {
    let cancelled = false
    const body = new ReadableStream({
      start(controller) { setTimeout(() => { if (!cancelled) controller.close() }, 150) },
      cancel() { cancelled = true },
    })
    globalThis.fetch = (async () => new Response(body)) as unknown as typeof fetch
    await expect(sendWechatText({ baseUrl: 'https://fixture.invalid', token: 'fixture', to: 'chat', text: 'test', timeoutMs: 20 }))
      .rejects.toThrow(/timed out/i)
    expect(cancelled).toBe(true)
  })
  it('encodes iLink client versions like the OpenClaw Weixin plugin', () => {
    expect(buildClientVersion('2.1.7')).toBe((2 << 16) | (1 << 8) | 7)
    expect(buildClientVersion('1.0.11')).toBe(65547)
  })

  it('extracts plain text from WeChat message items', () => {
    expect(extractWechatText([
      { type: 1, text_item: { text: 'hello' } },
    ])).toBe('hello')
  })

  it('extracts voice transcription when text items are absent', () => {
    expect(extractWechatText([
      { type: 3, voice_item: { text: 'voice text' } },
    ])).toBe('voice text')
  })

  it('preserves quoted text context', () => {
    expect(extractWechatText([
      {
        type: 1,
        text_item: { text: 'reply' },
        ref_msg: {
          title: 'quote title',
          message_item: { type: 1, text_item: { text: 'quoted body' } },
        },
      },
    ])).toBe('[引用: quote title | quoted body]\nreply')
  })

  it('collects image and file media candidates from message items', () => {
    expect(collectWechatMediaCandidates([
      {
        type: 2,
        msg_id: 'img-1',
        image_item: {
          aeskey: '00112233445566778899aabbccddeeff',
          media: {
            full_url: 'https://cdn.example.com/image',
            encrypt_query_param: 'enc=1',
          },
        },
      },
      {
        type: 4,
        msg_id: 'file-1',
        file_item: {
          file_name: 'report.pdf',
          media: {
            full_url: 'https://cdn.example.com/file',
            aes_key: Buffer.from('00112233445566778899aabbccddeeff').toString('base64'),
          },
        },
      },
    ])).toMatchObject([
      {
        kind: 'image',
        name: 'wechat-image-img-1.jpg',
        url: 'https://cdn.example.com/image',
      },
      {
        kind: 'file',
        name: 'report.pdf',
        url: 'https://cdn.example.com/file',
        mimeType: 'application/pdf',
      },
    ])
  })

  it('distinguishes poll cancellation from a normal long-poll timeout', async () => {
    globalThis.fetch = ((_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      return new Promise<Response>((_, reject) => {
        const signal = init!.signal!
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }) as typeof fetch
    const params = { baseUrl: 'http://127.0.0.1', token: 'fixture-token', getUpdatesBuf: 'cursor', timeoutMs: 25 }
    const stop = new AbortController()
    const cancelled = getWechatUpdates({ ...params, signal: stop.signal })
    stop.abort()
    await expect(cancelled).rejects.toBe(stop.signal.reason)
    await expect(getWechatUpdates({ ...params, signal: new AbortController().signal })).resolves.toEqual({
      ret: 0, msgs: [], get_updates_buf: 'cursor',
    })
  })

  it('throws when sendmessage returns a non-zero WeChat ret code', async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ ret: 40001, errmsg: 'bad context_token' }), { status: 200 })) as unknown as typeof fetch

    await expect(sendWechatText({
      baseUrl: 'https://api.example.com',
      token: 'token',
      to: 'user',
      text: 'hello',
      contextToken: 'stale-context',
    })).rejects.toThrow('wechatSendMessage returned 40001: bad context_token')
  })

  it('allows successful sendmessage responses', async () => {
    const requests: string[] = []
    globalThis.fetch = (async (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      requests.push(String(init?.body ?? ''))
      return new Response(JSON.stringify({ ret: 0 }), { status: 200 })
    }) as unknown as typeof fetch

    await sendWechatText({
      baseUrl: 'https://api.example.com',
      token: 'token',
      to: 'user',
      text: 'hello',
      contextToken: 'ctx',
    })

    expect(requests).toHaveLength(1)
    expect(JSON.parse(requests[0]!).msg.context_token).toBe('ctx')
  })

  it('throws when sendtyping returns a non-zero WeChat ret code', async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ ret: 42001, errmsg: 'typing ticket expired' }), { status: 200 })) as unknown as typeof fetch

    await expect(sendWechatTyping({
      baseUrl: 'https://api.example.com',
      token: 'token',
      ilinkUserId: 'user',
      typingTicket: 'ticket',
      status: 'typing',
    })).rejects.toThrow('wechatSendTyping returned 42001: typing ticket expired')
  })
})
