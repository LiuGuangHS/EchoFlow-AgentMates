/**
 * Enterprise WeChat (企业微信) AI-bot QR provisioning.
 *
 * The 企业微信 console exposes a scan-to-create flow for 智能机器人: a GET
 * returns a short code plus an authorization URL, the admin scans it in the
 * WeCom app, and a second GET hands back the bot's `botid` / `secret`. Those
 * two values are everything the WebSocket runtime needs, so binding never
 * requires the user to open the admin console or copy a secret by hand.
 *
 * Shaped like `adapters/wechat/protocol.ts`: the module owns the in-flight
 * login sessions so the HTTP API stays a thin start/poll pair.
 */

import * as crypto from 'node:crypto'
import { QrSessions, readQrJson } from '../common/qr-sessions.js'
import { withDeadline } from '../common/transport.js'
import { LEGACY_IM_OAUTH_SOURCES } from '../../src/shared/brandCompatibility.js'

const GENERATE_URL = 'https://work.weixin.qq.com/ai/qc/generate'
const POLL_URL = 'https://work.weixin.qq.com/ai/qc/query_result'
const REQUEST_TIMEOUT_MS = 10_000
/** The console invalidates a scan code after five minutes. */
const QR_TTL_MS = 5 * 60_000
export const WECOM_POLL_INTERVAL_MS = 3_000

const DEFAULT_SOURCE = LEGACY_IM_OAUTH_SOURCES.default

type WecomLoginSession = {
  scode: string
  verificationUrl: string
  expiresAt: number
}

export type WecomQrStartResult = {
  sessionKey: string
  verificationUrl: string
  expiresAt: number
  pollIntervalMs: number
  message: string
}

export type WecomQrPollResult =
  | { connected: true; botId: string; secret: string }
  | { connected: false; status: 'waiting' | 'expired' | 'failed' | 'not_started'; message: string }

const activeLogins = new QrSessions<WecomLoginSession, WecomQrStartResult, WecomQrPollResult>(
  { connected: false, status: 'not_started', message: '当前没有进行中的企业微信绑定，请重新生成二维码。' },
  () => ({ connected: false, status: 'waiting', message: '等待企业微信扫码确认...' }),
)

function cleanString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/** Only the console's own HTTPS origin may be turned into a QR image. */
function safeVerificationUrl(value: unknown): string | null {
  const raw = cleanString(value)
  if (!raw) return null
  try {
    const url = new URL(raw)
    const safeHost = url.hostname === 'work.weixin.qq.com'
    const safePort = !url.port || url.port === '443'
    if (url.protocol !== 'https:' || !safeHost || !safePort) return null
    if (url.username || url.password) return null
    return url.href
  } catch {
    return null
  }
}

function currentPlatformCode(platform: NodeJS.Platform = process.platform): 1 | 2 | 3 {
  if (platform === 'win32') return 2
  if (platform === 'linux') return 3
  return 1
}

function requestJson(url: URL, fetchImpl: typeof fetch, parent: AbortSignal): Promise<Record<string, any>> {
  return withDeadline('WeCom QR login', async signal => {
    const response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'error',
      signal,
      headers: { accept: 'application/json' },
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      throw new Error(`Enterprise WeChat QR service returned HTTP ${response.status}`)
    }
    const body = await readQrJson(response, signal)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('Enterprise WeChat QR service returned a non-JSON response')
    }
    return body as Record<string, any>
  }, { timeoutMs: REQUEST_TIMEOUT_MS, signal: parent })
}

export async function startWecomQrLogin(
  opts: { force?: boolean; sessionKey?: string; source?: string; fetchImpl?: typeof fetch } = {},
): Promise<WecomQrStartResult> {
  const sessionKey = opts.sessionKey || crypto.randomUUID()
  const describe = (session: WecomLoginSession, message: string): WecomQrStartResult => ({
    sessionKey,
    verificationUrl: session.verificationUrl,
    expiresAt: session.expiresAt,
    pollIntervalMs: WECOM_POLL_INTERVAL_MS,
    message,
  })

  return activeLogins.start(sessionKey, async signal => {
    const url = new URL(GENERATE_URL)
    url.searchParams.set('source', opts.source || DEFAULT_SOURCE)
    url.searchParams.set('plat', String(currentPlatformCode()))
    const body = await requestJson(url, opts.fetchImpl ?? fetch, signal)
    const scode = cleanString(body?.data?.scode)
    const verificationUrl = safeVerificationUrl(body?.data?.auth_url)
    if (!scode || !verificationUrl) {
      throw new Error('Enterprise WeChat QR service returned invalid data')
    }

    const session = { scode, verificationUrl, expiresAt: Date.now() + QR_TTL_MS }
    return {
      session,
      result: describe(session, '使用企业微信扫描二维码，创建并授权智能机器人。'),
    }
  }, opts.force ? undefined : session => describe(session, '二维码已就绪，请使用企业微信扫描。'))
}

export function pollWecomQrLogin(opts: {
  sessionKey: string
  fetchImpl?: typeof fetch
  onSuccess?: (result: Extract<WecomQrPollResult, { connected: true }>) => Promise<void>
}): Promise<WecomQrPollResult> {
  return activeLogins.poll(
    opts.sessionKey,
    (session, signal) => requestPoll(session, opts.fetchImpl ?? fetch, signal),
    result => result.connected ? opts.onSuccess?.(result) : undefined,
  )
}

async function requestPoll(
  session: WecomLoginSession,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<WecomQrPollResult | undefined> {
  const url = new URL(POLL_URL)
  url.searchParams.set('scode', session.scode)
  const body = await requestJson(url, fetchImpl, signal)
  const status = cleanString(body?.data?.status)?.toLowerCase()

  if (status === 'success') {
    const botId = cleanString(body?.data?.bot_info?.botid)
    const secret = cleanString(body?.data?.bot_info?.secret)
    if (!botId || !secret) {
      return {
        connected: false,
        status: 'failed',
        message: '企业微信返回的机器人凭据不完整，请重新扫码。',
      }
    }
    return { connected: true, botId, secret }
  }

  if (status === 'expired' || status === 'timeout') {
    return { connected: false, status: 'expired', message: '二维码已过期，请重新生成。' }
  }

  if (status === 'fail' || status === 'failed' || status === 'error') {
    return { connected: false, status: 'failed', message: '企业微信授权失败，请重新扫码。' }
  }
}

/** Drop an in-flight attempt (user cancelled or rebound). */
export function cancelWecomQrLogin(sessionKey: string): void {
  activeLogins.cancel(sessionKey)
}

export function cancelAllWecomQrLogins(): void {
  activeLogins.cancelAll()
}

/** Test seam: the module-level session map must not leak across test cases. */
export const resetWecomQrLoginsForTest = cancelAllWecomQrLogins
