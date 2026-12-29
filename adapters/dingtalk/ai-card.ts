import { readLegacyProductEnv } from '../../src/shared/brandCompatibility'
import { readResponseBytes, withDeadline } from '../common/transport.js'
import type { DingTalkCardReceipts } from './card-receipts.js'

const DINGTALK_API = 'https://api.dingtalk.com'
const AI_CARD_TEMPLATE_ID = '02fcf2f4-5e02-4a85-b672-46d1f715543e.schema'
const CARD_API_MAX_QPS = 20
const QPS_BACKOFF_DURATION_MS = 2_000
const DEFAULT_IM_CARD_REQUEST_TIMEOUT_MS = 15_000
const CARD_REJECTION_STATUSES = new Set([400, 401, 403, 404, 405, 410, 413, 415, 422])

const AICardStatus = {
  INPUTING: '2',
  FINISHED: '3',
} as const
type AICardFlowStatus = (typeof AICardStatus)[keyof typeof AICardStatus]

export type DingTalkAiCardTarget =
  | { type: 'user'; userId: string }
  | { type: 'group'; openConversationId: string }

export type DingTalkAiCardInstance = {
  cardInstanceId: string
  accessToken: string
  tokenExpireTime: number
  inputingStarted: boolean
}

export type DingTalkCreateCardOptions = {
  signal?: AbortSignal
  cardTemplateId?: string
  outTrackId?: string
  cardParamMap?: Record<string, unknown>
  callbackRouteKey?: string
}

type TokenProvider = (signal?: AbortSignal) => Promise<string>

export type DingTalkCardDelivery = {
  signal?: AbortSignal
  receipts?: DingTalkCardReceipts
}

export class DingTalkCardDeliveryUnknown extends Error {}

class CardRateLimitError extends Error {}

export class DingTalkAiCardService {
  constructor(
    private readonly getAccessToken: TokenProvider,
    private readonly robotCode: string,
  ) {}

  async createForTarget(
    target: DingTalkAiCardTarget,
    options: DingTalkCreateCardOptions = {},
  ): Promise<DingTalkAiCardInstance | null> {
    try {
      const token = await this.getAccessToken(options.signal)
      const cardInstanceId = options.outTrackId ?? `card_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
      const createBody: Record<string, unknown> = {
        cardTemplateId: options.cardTemplateId || AI_CARD_TEMPLATE_ID,
        outTrackId: cardInstanceId,
        cardData: {
          cardParamMap: {
            config: JSON.stringify({ autoLayout: true }),
            ...options.cardParamMap,
          },
        },
        callbackType: 'STREAM',
        imGroupOpenSpaceModel: { supportForward: true },
        imRobotOpenSpaceModel: { supportForward: true },
      }
      if (options.callbackRouteKey) createBody.callbackRouteKey = options.callbackRouteKey
      const transport = { signal: options.signal }
      await requestJson('POST', '/v1.0/card/instances', token, createBody, transport)
      const deliver = buildDeliverBody(cardInstanceId, target, this.robotCode)
      await requestJson('POST', '/v1.0/card/instances/deliver', token, deliver, transport)

      return {
        cardInstanceId,
        accessToken: token,
        tokenExpireTime: Date.now() + 2 * 60 * 60 * 1000,
        inputingStarted: false,
      }
    } catch (err) {
      console.warn('[DingTalk][AICard] create failed:', err instanceof Error ? err.message : err)
      return null
    }
  }

  async stream(
    card: DingTalkAiCardInstance,
    content: string,
    finished = false,
    delivery: DingTalkCardDelivery = {},
  ): Promise<void> {
    await this.ensureValidToken(card, delivery.signal)

    if (!card.inputingStarted) {
      // For a short reply the final frame must be the first request carrying its answer.
      await this.updateStatus(card, AICardStatus.INPUTING, finished ? '▍' : content, delivery.signal)
      card.inputingStarted = true
    }

    await withCardRateLimit(() =>
      requestJson('PUT', '/v1.0/card/streaming', card.accessToken, {
        outTrackId: card.cardInstanceId,
        guid: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        key: 'msgContent',
        content: ensureTableBlankLines(content),
        isFull: true,
        isFinalize: finished,
        isError: false,
      }, delivery, finished ? card.cardInstanceId : undefined),
    )
  }

  async finish(card: DingTalkAiCardInstance, content: string, delivery: DingTalkCardDelivery = {}): Promise<void> {
    await this.stream(card, content, true, delivery)
    try {
      await this.updateStatus(card, AICardStatus.FINISHED, content, delivery.signal)
    } catch (err) {
      console.warn('[DingTalk][AICard] finish status failed:', err instanceof Error ? err.message : err)
    }
  }

  private async updateStatus(
    card: DingTalkAiCardInstance,
    flowStatus: AICardFlowStatus,
    content: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const body: Record<string, unknown> = {
      outTrackId: card.cardInstanceId,
      cardData: {
        cardParamMap: {
          flowStatus,
          msgContent: ensureTableBlankLines(content),
          staticMsgContent: '',
          sys_full_json_obj: JSON.stringify({ order: ['msgContent'] }),
          config: JSON.stringify({ autoLayout: true }),
        },
      },
    }
    if (flowStatus === AICardStatus.FINISHED) {
      body.cardUpdateOptions = { updateCardDataByKey: true }
    }

    await withCardRateLimit(() =>
      requestJson('PUT', '/v1.0/card/instances', card.accessToken, body, { signal }),
    )
  }

  private async ensureValidToken(card: DingTalkAiCardInstance, signal?: AbortSignal): Promise<void> {
    if (Date.now() <= card.tokenExpireTime - 5 * 60 * 1000) return
    card.accessToken = await this.getAccessToken(signal)
    card.tokenExpireTime = Date.now() + 2 * 60 * 60 * 1000
  }
}

export function buildDeliverBody(
  cardInstanceId: string,
  target: DingTalkAiCardTarget,
  robotCode: string,
): Record<string, unknown> {
  const base = { outTrackId: cardInstanceId, userIdType: 1 }
  if (target.type === 'group') {
    return {
      ...base,
      openSpaceId: `dtv1.card//IM_GROUP.${target.openConversationId}`,
      imGroupOpenDeliverModel: {
        robotCode,
      },
    }
  }

  return {
    ...base,
    openSpaceId: `dtv1.card//IM_ROBOT.${target.userId}`,
    imRobotOpenDeliverModel: {
      spaceType: 'IM_ROBOT',
      robotCode,
      extension: {
        dynamicSummary: 'true',
      },
    },
  }
}

export function isRetryableDingTalkRejection(response: Response, errcode?: unknown): boolean {
  return response.status === 429 || response.status === 503 ||
    (response.ok && typeof errcode === 'number' && errcode !== 0)
}

async function finalFrameRejected(response: Response, signal: AbortSignal): Promise<boolean> {
  if (response.status === 204) return false
  const bytes = await readResponseBytes(response, signal, 128 * 1024)
  const receipt: unknown = JSON.parse(bytes.toString('utf8'))
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) throw new Error('Invalid card receipt')
  return ('success' in receipt && receipt.success === false) ||
    ('errcode' in receipt && isRetryableDingTalkRejection(response, receipt.errcode))
}

async function requestJson(
  method: 'POST' | 'PUT',
  path: string,
  token: string,
  body: Record<string, unknown>,
  delivery: DingTalkCardDelivery = {},
  finalCardId?: string,
): Promise<void> {
  const label = `${method} ${path}`
  const payload = JSON.stringify(body)
  const timeoutMs = getImCardRequestTimeoutMs()
  let unconfirmed = false
  let clearReceipt: (() => void) | undefined
  try {
    await withDeadline(label, async signal => {
      if (finalCardId) {
        clearReceipt = delivery.receipts?.begin(finalCardId)
        unconfirmed = true
      }
      const res = await fetch(`${DINGTALK_API}${path}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'x-acs-dingtalk-access-token': token,
        },
        body: payload,
        signal,
      })
      // A discarded response may still hold a socket, including after a late fetch.
      const readBody = res.ok ? !!finalCardId : res.status === 403
      if (!readBody || signal.aborted) void res.body?.cancel().catch(() => {})
      signal.throwIfAborted()
      if (res.ok) {
        const rejected = finalCardId && await finalFrameRejected(res, signal)
        signal.throwIfAborted()
        unconfirmed = false
        if (rejected) throw new Error(`${label} rejected`)
        return
      }
      // Timeouts, conflicts and upstream failures can follow acceptance.
      if (CARD_REJECTION_STATUSES.has(res.status) || isRetryableDingTalkRejection(res)) unconfirmed = false
      if (res.status === 403 && (await readResponseBytes(res, signal, 128 * 1024)).includes('QpsLimit')) {
        throw new CardRateLimitError(`${label} rate limited`)
      }
      throw new Error(`${label} failed: ${res.status}`)
    }, { timeoutMs, signal: delivery.signal })
  } catch (err) {
    if (unconfirmed) throw new DingTalkCardDeliveryUnknown(`${label} unconfirmed`)
    if (err instanceof Error && err.name === 'TimeoutError') {
      throw new Error(`${label} timed out after ${timeoutMs}ms`)
    }
    throw err
  } finally {
    if (!unconfirmed) clearReceipt?.()
  }
}

export function getImCardRequestTimeoutMs(): number {
  const raw = readLegacyProductEnv('IM_CARD_REQUEST_TIMEOUT_MS')
  const parsed = raw ? Number(raw) : DEFAULT_IM_CARD_REQUEST_TIMEOUT_MS
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_IM_CARD_REQUEST_TIMEOUT_MS
}

async function withCardRateLimit(fn: () => Promise<void>): Promise<void> {
  await cardRateLimiter.waitForToken()
  try {
    await fn()
  } catch (err) {
    if (!(err instanceof CardRateLimitError)) throw err
    cardRateLimiter.triggerBackoff()
    await cardRateLimiter.waitForToken()
    await fn()
  }
}

const cardRateLimiter = {
  tokens: CARD_API_MAX_QPS,
  lastRefillTime: Date.now(),
  backoffUntil: 0,
  queueTail: Promise.resolve() as Promise<unknown>,

  refill(): void {
    const now = Date.now()
    const elapsedSeconds = (now - this.lastRefillTime) / 1000
    if (elapsedSeconds <= 0) return
    this.tokens = Math.min(CARD_API_MAX_QPS, this.tokens + elapsedSeconds * CARD_API_MAX_QPS)
    this.lastRefillTime = now
  },

  async waitForToken(): Promise<void> {
    const prev = this.queueTail
    let release!: () => void
    this.queueTail = new Promise<void>((resolve) => {
      release = resolve
    })
    try {
      await prev.catch(() => {})
      const now = Date.now()
      if (now < this.backoffUntil) await sleep(this.backoffUntil - now)
      this.refill()
      if (this.tokens < 1) {
        await sleep(Math.ceil(((1 - this.tokens) / CARD_API_MAX_QPS) * 1000))
        this.refill()
      }
      this.tokens -= 1
    } finally {
      release()
    }
  },

  triggerBackoff(): void {
    const backoffEnd = Date.now() + QPS_BACKOFF_DURATION_MS
    this.backoffUntil = backoffEnd
    this.tokens = 0
    this.lastRefillTime = backoffEnd
  },
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isTableDivider(line: string): boolean {
  if (!line.includes('|')) return false
  let divider = line.trim()
  if (divider.startsWith('|')) divider = divider.slice(1)
  if (divider.endsWith('|')) divider = divider.slice(0, -1)
  return divider.split('|').every((cell) => /^:?-+:?$/.test(cell.trim()))
}

function ensureTableBlankLines(text: string): string {
  const lines = text.split('\n')
  const result: string[] = []
  const tableRowRegex = /^\s*\|?.*\|.*\|?\s*$/

  for (let i = 0; i < lines.length; i++) {
    const currentLine = lines[i] ?? ''
    const nextLine = lines[i + 1] ?? ''
    if (
      tableRowRegex.test(currentLine) &&
      isTableDivider(nextLine) &&
      i > 0 &&
      lines[i - 1]?.trim() !== '' &&
      !tableRowRegex.test(lines[i - 1] ?? '')
    ) {
      result.push('')
    }
    result.push(currentLine)
  }
  return result.join('\n')
}
