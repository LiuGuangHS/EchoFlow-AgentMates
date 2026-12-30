import * as crypto from 'node:crypto'
import * as path from 'node:path'
import {
  clearWhatsAppAuth,
  closeWhatsAppSocket,
  createWhatsAppSocket,
  getWhatsAppDisconnectStatus,
  isWhatsAppLoggedOut,
  waitForWhatsAppCredsSave,
  type WhatsAppSocket,
} from './session.js'

export type WhatsAppLoginStartResult = {
  sessionKey: string
  qr?: string
  message: string
}

export type WhatsAppLoginPollResult =
  | {
      connected: true
      accountJid: string
      authDir: string
      message: string
    }
  | {
      connected: false
      status: 'waiting' | 'expired' | 'error'
      qr?: string
      message: string
    }

type CreateLoginSocket = typeof createWhatsAppSocket

type LoginSession = {
  authDir: string
  sock?: WhatsAppSocket
  createSocket: CreateLoginSocket
  qr?: string
  connected: boolean
  accountJid?: string
  error?: string
  restarts: number
  createdAt: number
}

const LOGIN_TTL_MS = 2 * 60 * 1000
const WAIT_FOR_QR_MS = 20_000
// After a successful QR scan WhatsApp always closes the socket with
// DisconnectReason.restartRequired; login must reconnect to finish pairing.
const POST_PAIRING_RESTART_STATUS = 515
// QR rotation exhausts after ~1min and closes with DisconnectReason.timedOut;
// reconnecting serves a fresh QR instead of failing the login session.
const TIMED_OUT_STATUS = 408
const MAX_LOGIN_RESTARTS = 5
const sessions = new Map<string, LoginSession>()
const closingSockets = new Map<string, Promise<void>>()

export async function startWhatsAppLoginWithQr(options: {
  authDir: string
  force?: boolean
  createSocket?: CreateLoginSocket
}): Promise<WhatsAppLoginStartResult> {
  const authDir = path.resolve(options.authDir)
  const expired = cleanupExpiredSessions()
  const previous = options.force ? cancelWhatsAppLogin(authDir) : closingSockets.get(authDir)

  const sessionKey = crypto.randomUUID()
  const session: LoginSession = {
    authDir,
    createSocket: options.createSocket ?? createWhatsAppSocket,
    connected: false,
    restarts: 0,
    createdAt: Date.now(),
  }
  sessions.set(sessionKey, session)
  try {
    await Promise.all([expired, previous])
    if (sessions.get(sessionKey) !== session) throw new Error('WhatsApp login expired')
    if (options.force) clearWhatsAppAuth(authDir)
    await connectLoginSocket(sessionKey, session)
  } catch (err) {
    sessions.delete(sessionKey)
    throw err
  }

  await waitForQr(sessionKey, session)
  if (sessions.get(sessionKey) !== session) throw new Error('WhatsApp login expired')
  return {
    sessionKey,
    qr: session.qr,
    message: session.qr
      ? 'Scan this QR in WhatsApp > Linked devices.'
      : 'Waiting for WhatsApp QR code...',
  }
}

async function connectLoginSocket(sessionKey: string, session: LoginSession): Promise<void> {
  const sock = await session.createSocket({
    authDir: session.authDir,
    onQr: (qr) => {
      session.qr = qr
    },
    onCredsSaveError: () => {
      session.error = 'WhatsApp credentials could not be saved. Please scan again.'
    },
  })
  session.sock = sock
  if (sessions.get(sessionKey) !== session) {
    await closeLoginSocket(session, 'WhatsApp login superseded')
    return
  }

  sock.ev.on('connection.update', async (update) => {
    if (sessions.get(sessionKey) !== session || session.sock !== sock || session.error) return
    if (update.qr) {
      session.qr = update.qr
    }
    if (update.connection === 'open') {
      await waitForWhatsAppCredsSave(session.authDir)
      if (sessions.get(sessionKey) !== session || session.sock !== sock || session.error) return
      session.connected = true
      session.accountJid = sock.user?.id ?? ''
    }
    if (update.connection === 'close') {
      if (isWhatsAppLoggedOut(update.lastDisconnect?.error)) {
        session.error = 'WhatsApp session logged out. Please scan again.'
        return
      }
      const status = getWhatsAppDisconnectStatus(update.lastDisconnect?.error)
      const shouldRestart = !session.connected && (status === POST_PAIRING_RESTART_STATUS || status === TIMED_OUT_STATUS)
        && session.restarts < MAX_LOGIN_RESTARTS
      if (!shouldRestart) {
        session.error = 'WhatsApp login connection closed. Please retry.'
        return
      }
      session.restarts += 1
      try {
        await closeLoginSocket(session, 'WhatsApp login restart')
        if (sessions.get(sessionKey) !== session || session.error) return
        await connectLoginSocket(sessionKey, session)
      } catch (err) {
        if (sessions.get(sessionKey) !== session) return
        console.warn('[WhatsApp] Login socket restart failed:', err instanceof Error ? err.message : err)
        session.error = 'WhatsApp login connection closed. Please retry.'
      }
    }
  })
}

export async function pollWhatsAppLoginWithQr(options: {
  sessionKey: string
}): Promise<WhatsAppLoginPollResult> {
  await cleanupExpiredSessions()
  const session = sessions.get(options.sessionKey)
  if (!session) {
    return {
      connected: false,
      status: 'expired',
      message: 'WhatsApp login session expired. Generate a new QR code.',
    }
  }

  if (session.connected && session.sock && !session.error) {
    const socket = session.sock
    await waitForWhatsAppCredsSave(session.authDir)
    const accountJid = session.accountJid || socket.user?.id || ''
    await closeLoginSocket(session, 'WhatsApp login complete')
    if (sessions.get(options.sessionKey) !== session) {
      return { connected: false, status: 'expired', message: 'WhatsApp login session expired. Generate a new QR code.' }
    }
    sessions.delete(options.sessionKey)
    // Socket teardown can enqueue the final credential write.
    if (session.error) return { connected: false, status: 'error', message: session.error }
    return {
      connected: true,
      accountJid,
      authDir: session.authDir,
      message: 'WhatsApp linked successfully.',
    }
  }

  if (session.error) {
    sessions.delete(options.sessionKey)
    await closeLoginSocket(session, 'WhatsApp login error')
    return {
      connected: false,
      status: 'error',
      message: session.error,
    }
  }

  return {
    connected: false,
    status: 'waiting',
    qr: session.qr,
    message: session.qr
      ? 'Waiting for WhatsApp scan confirmation...'
      : 'Waiting for WhatsApp QR code...',
  }
}

function closeLoginSocket(session: LoginSession, reason: string) {
  const { authDir, sock } = session
  const pending = closingSockets.get(authDir)
  if (!sock) return pending
  session.sock = undefined
  const closing = Promise.all([pending, closeWhatsAppSocket(sock, reason)])
    .then(() => waitForWhatsAppCredsSave(authDir))
    .finally(() => {
      if (closingSockets.get(authDir) === closing) closingSockets.delete(authDir)
    })
  closingSockets.set(authDir, closing)
  return closing
}

export async function cancelWhatsAppLogin(authDir: string): Promise<void> {
  const directory = path.resolve(authDir)
  const pending = [closingSockets.get(directory)]
  for (const [sessionKey, session] of sessions) {
    if (session.authDir !== directory) continue
    sessions.delete(sessionKey)
    pending.push(closeLoginSocket(session, 'WhatsApp login superseded'))
  }
  await Promise.all(pending)
  await waitForWhatsAppCredsSave(directory)
}

export async function logoutWhatsAppAuth(authDir: string): Promise<void> {
  await cancelWhatsAppLogin(authDir)
  clearWhatsAppAuth(authDir)
}

function waitForQr(sessionKey: string, session: LoginSession): Promise<void> {
  return new Promise((resolve) => {
    if (sessions.get(sessionKey) !== session || session.qr || session.connected) return resolve()
    const timer = setInterval(() => {
      if (sessions.get(sessionKey) !== session || session.qr || session.connected || Date.now() - session.createdAt > WAIT_FOR_QR_MS) {
        clearInterval(timer)
        resolve()
      }
    }, 250)
  })
}

async function cleanupExpiredSessions(): Promise<void> {
  const now = Date.now()
  const pending: ReturnType<typeof closeLoginSocket>[] = []
  for (const [sessionKey, session] of sessions) {
    if (now - session.createdAt <= LOGIN_TTL_MS) continue
    sessions.delete(sessionKey)
    pending.push(closeLoginSocket(session, 'WhatsApp login expired'))
  }
  await Promise.all(pending)
}
