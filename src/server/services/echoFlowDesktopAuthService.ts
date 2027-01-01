import { createServer, type Server } from 'node:http'
import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { echoFlowMainFreeRetryAfterMs } from '../proxy/echoFlowMainFreeRetry.js'
import {
  ECHOFLOW_BASE_URLS,
  EchoFlowApiError,
  echoFlowAccountService,
  type EchoFlowAccount,
  type EchoFlowApiService,
} from './echoflowApiService.js'
import { getNetworkProxyFetchOptions, loadNetworkSettings } from './networkSettings.js'

const CALLBACK_PATH = '/desktop-login/callback'
const CODE_PATTERN = /^[A-Za-z0-9]{16,128}$/
const REQUEST_TIMEOUT_MS = 15_000
const EXCHANGE_TIMEOUT_MS = 15_000
const DEFAULT_LIFETIME_MS = 15 * 60_000
const EXCHANGE_RETRY_MS = 3_000
const MAX_ATTEMPTS = 20

export const DESKTOP_AUTH_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
export const DESKTOP_AUTH_ACCEPT_LANGUAGE = 'zh-CN'

type AuthFailure = 'denied' | 'exchange_failed' | 'account_unverified' | 'save_failed'

export type DesktopAuthStatus = {
  status: 'pending' | 'authorized' | 'failed' | 'expired' | 'cancelled'
  callbackReceived?: boolean
  reason?: AuthFailure
  account?: EchoFlowAccount
  message?: string
}

type TerminalStatus =
  | { status: 'authorized'; account: EchoFlowAccount }
  | { status: 'failed'; reason: AuthFailure; message: string }
  | { status: 'expired' | 'cancelled'; message?: string }

type Attempt = DesktopAuthStatus & {
  id: string
  requestId: string
  secret: string
  baseUrl: string
  expiresAt: number
  received: boolean
  accountVersion?: AbortSignal
  abortController: AbortController
  timer?: ReturnType<typeof setTimeout>
  finishedAt?: number
}

type MainAccountStore = Pick<EchoFlowApiService, 'setCredential'> & Partial<Pick<EchoFlowApiService, 'accountVersion'>>

export class EchoFlowDesktopAuthService {
  private readonly attempts = new Map<string, Attempt>()
  private readonly starting = new Set<AbortController>()

  constructor(
    private readonly accountService: MainAccountStore = echoFlowAccountService,
    private readonly baseUrls: Record<'main', string> = { main: ECHOFLOW_BASE_URLS.main },
  ) {}

  async startDesktopAuth(): Promise<{ attemptId: string; authUrl: string; expiresAt: number }> {
    this.sweep()
    const baseUrl = this.baseUrls.main.replace(/\/+$/, '')
    const id = randomUUID()
    const accountVersion = this.accountService.accountVersion?.('main').signal
    const controller = new AbortController()
    const { signal } = controller
    const server = createServer((req, res) => {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('Connection', 'close')
      const attempt = this.attempts.get(id)
      const code = req.method === 'GET' && attempt && !attempt.received
        ? readApproval(req.url, attempt)
        : undefined
      if (!attempt || !code) {
        res.writeHead(400)
        res.end('Invalid or expired callback')
        return
      }
      attempt.received = true
      res.end('已收到授权回调，请返回客户端确认登录结果。')
      void this.complete(attempt, code)
    })

    this.starting.add(controller)
    try {
      const port = await listenOnLoopback(server)
      signal.throwIfAborted()
      signal.addEventListener('abort', () => closeListener(server), { once: true })
      const response = await this.fetchWithTimeout(`${baseUrl}/api/desktop-auth/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': DESKTOP_AUTH_USER_AGENT },
        body: JSON.stringify({ callback_port: port }),
      }, REQUEST_TIMEOUT_MS, signal)
      const { success, data } = await readEnvelope(response)
      signal.throwIfAborted()
      const { request_id: requestId, secret, expires_in: seconds } = data
      if (!response.ok || (success !== undefined && success !== true) || typeof requestId !== 'string' || !requestId.trim() ||
          typeof secret !== 'string' || !secret.trim() || accountVersion?.aborted ||
          (seconds !== undefined && (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0))) {
        throw new EchoFlowApiError('service_unavailable', response.status, 'desktop authorization request refused')
      }
      const lifetime = typeof seconds === 'number' ? Math.min(seconds * 1000, DEFAULT_LIFETIME_MS) : DEFAULT_LIFETIME_MS
      const expiresAt = Date.now() + lifetime
      const attempt: Attempt = {
        id, requestId, secret, baseUrl, expiresAt, accountVersion,
        status: 'pending', received: false, abortController: controller,
      }
      attempt.timer = setTimeout(() => this.finish(attempt, { status: 'expired', message: 'authorization timed out' }), lifetime)
      attempt.timer.unref?.()
      // Other starts can finish while the listener and upstream request are pending.
      this.makeRoomForAttempt()
      this.attempts.set(id, attempt)
      const authUrl = `${baseUrl}/desktop-login?request=${encodeURIComponent(requestId)}`
      return { attemptId: id, authUrl, expiresAt }
    } catch (error) {
      controller.abort()
      if (server.listening) closeListener(server)
      if (error instanceof EchoFlowApiError) throw error
      throw new EchoFlowApiError('service_unavailable', undefined, 'desktop authorization request failed')
    } finally {
      this.starting.delete(controller)
    }
  }

  private async complete(attempt: Attempt, code: string): Promise<void> {
    const { signal } = attempt.abortController
    let reason: AuthFailure = 'exchange_failed'
    let message = 'could not confirm the browser authorization'
    try {
      const exchange = await this.exchange(attempt, code)
      if (!exchange || !this.pending(attempt)) return
      const { userId, cookie } = exchange
      reason = 'account_unverified'
      message = 'the session could not be verified with the station'
      const me = await this.fetchWithTimeout(`${attempt.baseUrl}/api/user/self`, {
        method: 'GET',
        headers: {
          Cookie: cookie,
          'New-Api-User': userId ?? '',
          'X-Forwarded-Host': new URL(attempt.baseUrl).host,
          'Cache-Control': 'no-store',
          'User-Agent': DESKTOP_AUTH_USER_AGENT,
          'Accept-Language': DESKTOP_AUTH_ACCEPT_LANGUAGE,
        },
      }, EXCHANGE_TIMEOUT_MS, signal)
      const { success, data } = await readEnvelope(me)
      if (!this.pending(attempt)) return
      const reported = accountId(data)
      if (!me.ok || success !== true || !reported || (userId !== undefined && userId !== reported)) {
        this.finish(attempt, { status: 'failed', reason, message })
        return
      }
      reason = 'save_failed'
      message = 'failed to store the verified session'
      const account = await this.saveSession(attempt, reported, cookie)
      if (!this.pending(attempt)) return
      if (!account || account.userId !== reported || account.live === false || (account.endpoint && account.endpoint !== 'main')) {
        this.finish(attempt, { status: 'failed', reason, message })
        return
      }
      this.finish(attempt, { status: 'authorized', account })
    } catch {
      if (this.pending(attempt)) this.finish(attempt, { status: 'failed', reason, message })
    }
  }

  private saveSession(attempt: Attempt, userId: string, cookie: string) {
    const saving = this.accountService.setCredential('main', {
      kind: 'session', source: 'desktop-auth', userId, cookie,
      browser: { userAgent: DESKTOP_AUTH_USER_AGENT, acceptLanguage: DESKTOP_AUTH_ACCEPT_LANGUAGE },
    }, attempt.abortController.signal)
    // setCredential starts its own version before awaiting station verification.
    attempt.accountVersion = this.accountService.accountVersion?.('main').signal
    return saving
  }

  private async exchange(attempt: Attempt, code: string) {
    const { signal } = attempt.abortController
    while (this.pending(attempt)) {
      const response = await this.fetchWithTimeout(`${attempt.baseUrl}/api/desktop-auth/exchange`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': DESKTOP_AUTH_USER_AGENT,
          'Accept-Language': DESKTOP_AUTH_ACCEPT_LANGUAGE,
        },
        body: JSON.stringify({ request_id: attempt.requestId, secret: attempt.secret, approval_code: code }),
      }, EXCHANGE_TIMEOUT_MS, signal)
      const { success, data } = await readEnvelope(response)
      if (!this.pending(attempt)) return
      if (data.status === 'cancelled' || data.status === 'expired') {
        this.finish(attempt, { status: data.status })
        return
      }
      // Only a definite pending or rate-limited response permits repeating the approval.
      const refused = data.status === 'denied' || data.status === 'failed'
      const waiting = response.ok && success === true && data.status === 'pending'
      if (!refused && (response.status === 429 || waiting)) {
        const retry = Math.max(EXCHANGE_RETRY_MS, echoFlowMainFreeRetryAfterMs(response.headers) ?? 0)
        await delay(Math.min(retry, attempt.expiresAt - Date.now()), undefined, { signal, ref: false })
        continue
      }
      if (refused || !response.ok || success !== true) {
        const denied = data.status === 'denied' || response.status === 401 || response.status === 403
        this.finish(attempt, {
          status: 'failed', reason: denied ? 'denied' : 'exchange_failed',
          message: denied ? 'browser authorization was refused' : 'could not confirm the browser authorization',
        })
        return
      }
      const cookie = cookieHeaderFrom(response)
      if (!cookie) {
        this.finish(attempt, { status: 'failed', reason: 'exchange_failed', message: 'the station did not return a session cookie' })
        return
      }
      return { cookie, userId: accountId(data) }
    }
  }

  private pending(attempt: Attempt): boolean {
    if (attempt.status !== 'pending') return false
    if (attempt.accountVersion?.aborted) {
      this.finish(attempt, { status: 'cancelled' })
      return false
    }
    if (Date.now() >= attempt.expiresAt) {
      this.finish(attempt, { status: 'expired', message: 'authorization timed out' })
      return false
    }
    return true
  }

  getDesktopAuthStatus(attemptId: string, includeProgress = false): DesktopAuthStatus {
    this.sweep()
    const attempt = this.attempts.get(attemptId)
    if (!attempt) return { status: 'expired' }
    return {
      status: attempt.status,
      ...(includeProgress && attempt.status === 'pending' ? { callbackReceived: attempt.received } : {}),
      ...(includeProgress && attempt.reason ? { reason: attempt.reason } : {}),
      ...(attempt.account ? { account: attempt.account } : {}),
      ...(attempt.message ? { message: attempt.message } : {}),
    }
  }

  cancelDesktopAuth(attemptId: string): DesktopAuthStatus {
    this.sweep()
    const attempt = this.attempts.get(attemptId)
    if (attempt) this.finish(attempt, { status: 'cancelled' })
    return { status: attempt?.status ?? 'cancelled' }
  }

  dispose(): void {
    for (const controller of this.starting) controller.abort()
    this.starting.clear()
    for (const attempt of this.attempts.values()) this.finish(attempt, { status: 'cancelled' })
    this.attempts.clear()
  }

  private finish(attempt: Attempt, update: TerminalStatus): void {
    if (attempt.status !== 'pending') return
    attempt.finishedAt = Date.now()
    attempt.status = update.status
    if (update.status === 'failed') attempt.reason = update.reason
    if (update.status === 'authorized') attempt.account = update.account
    else if (update.message) attempt.message = update.message
    if (attempt.timer) clearTimeout(attempt.timer)
    attempt.abortController.abort()
    attempt.secret = ''
  }

  private makeRoomForAttempt(): void {
    while (this.attempts.size >= MAX_ATTEMPTS) {
      const oldest = [...this.attempts.values()].find(entry => entry.status !== 'pending') ?? this.attempts.values().next().value
      if (!oldest) break
      this.finish(oldest, { status: 'cancelled' })
      this.attempts.delete(oldest.id)
    }
  }

  private sweep(): void {
    const now = Date.now()
    for (const [id, attempt] of this.attempts) {
      if (attempt.status === 'pending') this.pending(attempt)
      else if (now - (attempt.finishedAt ?? 0) > 60_000 || (attempt.status === 'authorized' && attempt.accountVersion?.aborted)) {
        this.attempts.delete(id)
      }
    }
  }

  private async fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number, signal: AbortSignal): Promise<Response> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    const settings = await loadNetworkSettings()
    deadline.throwIfAborted()
    return fetch(url, {
      ...init, redirect: 'error', signal: deadline,
      ...getNetworkProxyFetchOptions(settings, url),
    })
  }
}

async function listenOnLoopback(server: Server) {
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      const address = server.address() as AddressInfo | null
      if (!address) reject(new Error('loopback listener failed'))
      else resolve(address.port)
    })
  })
  server.unref()
  return port
}

function closeListener(server: Server) {
  try { server.close() } catch {}
  try { server.closeAllConnections() } catch {}
}

function readApproval(path: string | undefined, attempt: Attempt) {
  if (attempt.status !== 'pending' || Date.now() >= attempt.expiresAt || !path?.startsWith(CALLBACK_PATH + '?')) return
  const params = new URLSearchParams(path.slice(CALLBACK_PATH.length))
  const code = params.get('code')
  if (path.includes('#') || params.has('error') ||
      params.getAll('request').length !== 1 || params.get('request') !== attempt.requestId ||
      params.getAll('code').length !== 1 || !code || !CODE_PATTERN.test(code)) return
  return code
}

async function readEnvelope(response: Response) {
  const body: unknown = await response.json().catch(() => null)
  const envelope = asRecord(body)
  const data = envelope.data === undefined ? envelope : asRecord(envelope.data)
  return { success: envelope.success, data }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function accountId(data: Record<string, unknown>) {
  // Only a missing id permits discovery via /self. Never pick a winner between two identities.
  let result: string | undefined
  for (const value of [data.id, data.user_id]) {
    if (value == null) continue
    if (typeof value !== 'string' && !Number.isSafeInteger(value)) throw new Error('invalid account id')
    const id = String(value).trim()
    if (!id || (result !== undefined && id !== result)) throw new Error('inconsistent account id')
    result = id
  }
  return result
}

function cookieHeaderFrom(response: Response): string {
  const headers = response.headers
  const list = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : []
  const entries = list.length ? list : [headers.get('set-cookie') ?? ''].filter(Boolean)
  return entries.map(entry => entry.split(';')[0]?.trim() ?? '').filter(Boolean).join('; ')
}

export const echoFlowDesktopAuthService = new EchoFlowDesktopAuthService()
