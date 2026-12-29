/**
 * QQ Open Platform QR provisioning.
 *
 * `@tencent-connect/qqbot-connector` drives the scan flow with callbacks and a
 * dispose function; the desktop settings page needs a start/poll pair it can
 * drive over HTTP. This module owns that adaptation: one attempt per session
 * key, terminal states latched so a slow poll still observes the result, and
 * QR refreshes surfaced so the UI can redraw the image.
 */

import * as crypto from 'node:crypto'
import { LEGACY_IM_OAUTH_SOURCES } from '../../src/shared/brandCompatibility.js'
import { QrSessions } from '../common/qr-sessions.js'

export type QqQrCredentials = { appId: string; appSecret: string; userOpenid?: string }

type QrConnectCallbacks = {
  onSuccess: (credentials: QqQrCredentials[]) => void
  onFailure: (error: Error) => void
  onQrDisplayed?: (url: string) => void
  onQrExpired?: () => void
}

type QrConnectOptions = {
  displayQrCodeToConsole?: boolean
  signal?: AbortSignal
  source?: string
}

export type StartQrConnect = (
  callbacks: QrConnectCallbacks,
  options?: QrConnectOptions,
) => () => void

export type QqQrStartResult = {
  sessionKey: string
  verificationUrl: string
  pollIntervalMs: number
  message: string
}

export type QqQrPollResult =
  | { connected: true; appId: string; appSecret: string; userOpenid?: string }
  | {
      connected: false
      status: 'waiting' | 'expired' | 'failed' | 'not_started'
      message: string
      /** Present when the connector rotated the code and the UI must redraw. */
      verificationUrl?: string
      qrRevision?: number
    }

const DEFAULT_SOURCE = LEGACY_IM_OAUTH_SOURCES.default
const QR_READY_TIMEOUT_MS = 20_000
const SESSION_TTL_MS = 10 * 60_000
export const QQ_POLL_INTERVAL_MS = 2_000

type QqLoginSession = {
  expiresAt: number
  verificationUrl: string
  qrRevision: number
  legacyRevision: number
  terminal?: QqQrPollResult
}

export const QQ_LOGIN_NOT_STARTED = {
  connected: false, status: 'not_started', message: '当前没有进行中的 QQ 绑定，请重新生成二维码。',
} as const

const waiting = { connected: false, status: 'waiting', message: '等待 QQ 扫码确认...' } as const
const activeLogins = new QrSessions<QqLoginSession, QqQrStartResult, QqQrPollResult>(QQ_LOGIN_NOT_STARTED, session => {
  // Older clients expect the image only once per rotation.
  const verificationUrl = session.legacyRevision === session.qrRevision ? undefined : session.verificationUrl
  session.legacyRevision = session.qrRevision
  return { ...waiting, verificationUrl }
})

let startQrConnectImpl: StartQrConnect | null = null

/** Test seam: inject a fake connector instead of loading the real SDK. */
export function setQqQrConnector(impl: StartQrConnect | null): void {
  startQrConnectImpl = impl
}

async function resolveConnector(): Promise<StartQrConnect> {
  if (startQrConnectImpl) return startQrConnectImpl
  const mod = await import('@tencent-connect/qqbot-connector')
  return mod.startQrConnect as unknown as StartQrConnect
}

export function startQqQrLogin(
  opts: { sessionKey?: string; source?: string } = {},
): Promise<QqQrStartResult> {
  const sessionKey = opts.sessionKey || crypto.randomUUID()
  // The settings page owns one connector, including while its first code is pending.
  activeLogins.cancelAll()
  return activeLogins.start(sessionKey, async signal => {
    const startQrConnect = await resolveConnector()
    signal.throwIfAborted()
    const session: QqLoginSession = {
      expiresAt: Date.now() + SESSION_TTL_MS,
      verificationUrl: '',
      qrRevision: 0,
      legacyRevision: 0,
    }
    const ready = Promise.withResolvers<void>()
    const dispose = startQrConnect({
      onQrDisplayed(url) {
        if (signal.aborted) return
        session.verificationUrl = url
        session.qrRevision += 1
        ready.resolve()
      },
      onSuccess(credentials) {
        if (signal.aborted || session.terminal) return
        const first = credentials?.[0]
        if (!first?.appId || !first.appSecret) {
          session.terminal = { connected: false, status: 'failed', message: 'QQ 返回的机器人凭据不完整，请重新扫码。' }
          return
        }
        session.terminal = {
          connected: true, appId: first.appId, appSecret: first.appSecret, userOpenid: first.userOpenid,
        }
      },
      onFailure(error) {
        if (signal.aborted || session.terminal) return
        const message = error?.message ?? 'QQ 扫码授权失败。'
        const status = /expire|timeout|过期/i.test(message) ? 'expired' : 'failed'
        session.terminal = { connected: false, status, message }
        ready.reject(error instanceof Error ? error : new Error(message))
      },
    }, { displayQrCodeToConsole: false, source: opts.source || DEFAULT_SOURCE })

    const stop = () => {
      ready.reject(signal.reason)
      try {
        dispose()
      } catch {
        // The connector may already have finished.
      }
    }
    signal.addEventListener('abort', stop, { once: true })
    const timer = setTimeout(() => ready.reject(new Error('QQ 二维码获取超时，请重试。')), QR_READY_TIMEOUT_MS)
    try {
      await ready.promise
    } catch (error) {
      if (!signal.aborted) {
        signal.removeEventListener('abort', stop)
        stop()
      }
      throw error
    } finally {
      clearTimeout(timer)
    }

    // Several callbacks can precede this continuation. Deliver the newest code once.
    session.qrRevision = 0
    return {
      session,
      result: {
        sessionKey,
        verificationUrl: session.verificationUrl,
        pollIntervalMs: QQ_POLL_INTERVAL_MS,
        message: '使用 QQ 扫描二维码，创建并授权机器人。',
      },
    }
  })
}

export function pollQqQrLogin(opts: { sessionKey: string; qrRevision?: number }): QqQrPollResult {
  const { sessionKey, qrRevision } = opts
  return activeLogins.pollSync(sessionKey, session => session.terminal, qrRevision === undefined ? undefined : session => {
    if (qrRevision === session.qrRevision) return { ...waiting, verificationUrl: undefined }
    return { ...waiting, verificationUrl: session.verificationUrl, qrRevision: session.qrRevision }
  })
}

export function currentQqQrUrl(sessionKey: string): string | undefined {
  return activeLogins.current(sessionKey)?.verificationUrl
}

export function cancelQqQrLogin(sessionKey: string): void {
  activeLogins.cancel(sessionKey)
}

export function cancelAllQqQrLogins(): void {
  activeLogins.cancelAll()
}

export const resetQqQrLoginsForTest = cancelAllQqQrLogins
