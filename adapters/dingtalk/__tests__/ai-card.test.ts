import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { buildDeliverBody, DingTalkAiCardService, DingTalkCardDeliveryUnknown } from '../ai-card.js'
import { deleteEnvWithLegacy, readLegacyProductEnv } from '../../../src/shared/brandCompatibility'

describe('DingTalk AI Card streaming', () => {
  const originalFetch = globalThis.fetch
  const calls: Array<{ url: string; method: string; body: any }> = []

  beforeEach(() => {
    calls.length = 0
    globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : null,
      })
      return new Response('{}', { status: 200 })
    }) as any
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('builds the official IM_ROBOT deliver payload', () => {
    expect(buildDeliverBody('card-1', { type: 'user', userId: 'staff-1' }, 'robot-1')).toMatchObject({
      outTrackId: 'card-1',
      openSpaceId: 'dtv1.card//IM_ROBOT.staff-1',
      imRobotOpenDeliverModel: {
        spaceType: 'IM_ROBOT',
        robotCode: 'robot-1',
      },
    })
  })

  it('creates, streams, and finishes an AI card', async () => {
    const service = new DingTalkAiCardService(async () => 'token-1', 'robot-1')
    const card = await service.createForTarget({ type: 'user', userId: 'staff-1' })

    expect(card?.cardInstanceId.startsWith('card_')).toBe(true)
    expect(calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      'POST /v1.0/card/instances',
      'POST /v1.0/card/instances/deliver',
    ])

    await service.stream(card!, 'Hello', false)
    expect(calls.at(-2)?.body.cardData.cardParamMap.flowStatus).toBe('2')
    expect(new URL(calls.at(-1)!.url).pathname).toBe('/v1.0/card/streaming')
    expect(calls.at(-1)?.body).toMatchObject({
      key: 'msgContent',
      content: 'Hello',
      isFull: true,
      isFinalize: false,
    })

    calls.length = 0
    await service.finish(card!, 'Final')
    expect(calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      'PUT /v1.0/card/streaming',
      'PUT /v1.0/card/instances',
    ])
    expect(calls[0]!.body.isFinalize).toBe(true)
    expect(calls[1]!.body.cardData.cardParamMap.flowStatus).toBe('3')
  })

  it('preserves long card text and inserts one blank line before an aligned table', async () => {
    const service = new DingTalkAiCardService(async () => 'token-1', 'robot-1')
    const card = await service.createForTarget({ type: 'user', userId: 'staff-1' })
    const summary = '本周进度正常，已完成例行检查。'.repeat(256)
    const table = '项目 | 数量\n:--- | ---:\n已完成 | 12'

    await service.finish(card!, `${summary}\n${table}`)

    const expected = `${summary}\n\n${table}`
    expect(calls.at(-2)?.body.content).toBe(expected)
    expect(calls.at(-1)?.body.cardData.cardParamMap.msgContent).toBe(expected)
  })

  it('recognizes a single-column table with a one-dash divider', async () => {
    const service = new DingTalkAiCardService(async () => 'token-1', 'robot-1')
    const card = await service.createForTarget({ type: 'user', userId: 'staff-1' })
    const table = '| 状态 |\n| :-: |\n| 已完成 |'

    await service.stream(card!, `进度\n${table}`)

    expect(calls.at(-1)?.body.content).toBe(`进度\n\n${table}`)
  })

  it('times out a hung card streaming request', async () => {
    const previousTimeout = readLegacyProductEnv('IM_CARD_REQUEST_TIMEOUT_MS')
    process.env.ECHOFLOW_IM_CARD_REQUEST_TIMEOUT_MS = '20'
    globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : null,
      })
      return await new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'))
        })
      })
    }) as any

    try {
      const service = new DingTalkAiCardService(async () => 'token-1', 'robot-1')
      const card = {
        cardInstanceId: 'card-hung',
        accessToken: 'token-1',
        tokenExpireTime: Date.now() + 60_000,
        inputingStarted: true,
      }

      await expect(service.stream(card, 'Hello', false)).rejects.toThrow(
        'PUT /v1.0/card/streaming timed out after 20ms',
      )
    } finally {
      if (previousTimeout === undefined) {
        deleteEnvWithLegacy(process.env, 'IM_CARD_REQUEST_TIMEOUT_MS')
      } else {
        process.env.ECHOFLOW_IM_CARD_REQUEST_TIMEOUT_MS = previousTimeout
      }
    }
  })

  it('distinguishes cancellation before dispatch from a transport failure after submission', async () => {
    const service = new DingTalkAiCardService(async () => 'token-1', 'robot-1')
    const card = await service.createForTarget({ type: 'user', userId: 'staff-1' })
    calls.length = 0
    const cancelled = new Error('socket closed')
    await expect(service.finish(card!, 'reply', { signal: AbortSignal.abort(cancelled) })).rejects.toBe(cancelled)
    expect(calls).toHaveLength(0)

    const submitted: string[] = []
    globalThis.fetch = mock(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      if (!body.isFinalize) return Response.json({})
      submitted.push(body.content)
      throw Object.assign(new Error('connection lost'), { status: 403, body: 'QpsLimit' })
    }) as any
    await expect(service.finish(card!, 'reply')).rejects.toBeInstanceOf(DingTalkCardDeliveryUnknown)
    expect(submitted).toEqual(['reply'])
  })

  it('releases an unread error response and keeps a client disconnect unconfirmed', async () => {
    const service = new DingTalkAiCardService(async () => 'token-1', 'robot-1')
    const card = await service.createForTarget({ type: 'user', userId: 'staff-1' })
    let cancelled = false
    globalThis.fetch = mock(async (_url: string, init: RequestInit) => {
      if (!JSON.parse(String(init.body)).isFinalize) return Response.json({})
      return new Response(new ReadableStream({
        cancel() { cancelled = true },
      }), { status: 499 })
    }) as any
    await expect(service.finish(card!, 'reply')).rejects.toBeInstanceOf(DingTalkCardDeliveryUnknown)
    expect(cancelled).toBe(true)
  })
})
