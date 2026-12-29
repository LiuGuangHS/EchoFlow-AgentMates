import { afterEach, describe, it, expect, spyOn } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { cancelWhatsAppLogin, logoutWhatsAppAuth, pollWhatsAppLoginWithQr, startWhatsAppLoginWithQr } from '../protocol.js'
import type { WhatsAppSocket } from '../session.js'

type ConnectionUpdate = {
  qr?: string
  connection?: 'open' | 'close'
  lastDisconnect?: { error: unknown }
}

type FakeSocket = {
  sock: WhatsAppSocket
  emit: (update: ConnectionUpdate) => Promise<void>
}

function makeFakeSocket(end: () => void | Promise<void> = () => {}): FakeSocket {
  const handlers: Array<(update: ConnectionUpdate) => void | Promise<void>> = []
  const sock = {
    user: { id: '8613800000000:1@s.whatsapp.net' },
    ev: {
      on: (event: string, handler: (update: ConnectionUpdate) => void | Promise<void>) => {
        if (event === 'connection.update') handlers.push(handler)
      },
    },
    end,
  }
  return {
    sock: sock as unknown as WhatsAppSocket,
    emit: async (update) => {
      for (const handler of handlers) await handler(update)
    },
  }
}

function makeFakeSocketFactory() {
  const sockets: FakeSocket[] = []
  const createSocket = async () => {
    const fake = makeFakeSocket()
    sockets.push(fake)
    return fake.sock
  }
  return { sockets, createSocket }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const authDirs: string[] = []

function makeTempAuthDir(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-protocol-test-'))
  authDirs.push(directory)
  return directory
}

afterEach(async () => {
  for (const authDir of authDirs.splice(0)) {
    await cancelWhatsAppLogin(authDir)
    fs.rmSync(authDir, { force: true, recursive: true })
  }
})

const restartError = (statusCode: number) => ({ output: { statusCode } })

describe('whatsapp login protocol', () => {
  it('keeps a forced login cancellable while the previous socket finishes closing', async () => {
    const authDir = makeTempAuthDir()
    const closing = Promise.withResolvers<void>()
    const ending = Promise.withResolvers<void>()
    const first = makeFakeSocket(() => {
      closing.resolve()
      return ending.promise
    })
    await startWhatsAppLoginWithQr({
      authDir,
      createSocket: async ({ onQr }) => {
        onQr?.('fixture')
        return first.sock
      },
    })
    let created = false
    const next = startWhatsAppLoginWithQr({
      authDir, force: true,
      createSocket: async ({ onQr }) => {
        created = true
        onQr?.('unexpected')
        return makeFakeSocket().sock
      },
    })
    await closing.promise
    const logout = logoutWhatsAppAuth(authDir)
    try {
      expect(fs.existsSync(authDir)).toBe(true)
      ending.resolve()
      await expect(next).rejects.toThrow('WhatsApp login expired')
      await logout
      expect(created).toBe(false)
      expect(fs.existsSync(authDir)).toBe(false)
    } finally {
      ending.resolve()
      await Promise.allSettled([next, logout])
    }
  })

  it('waits for the closing socket before restarting and cancels a restart on logout', async () => {
    const authDir = makeTempAuthDir()
    const ending = Promise.withResolvers<void>()
    const first = makeFakeSocket(() => ending.promise)
    let created = 0
    const start = await startWhatsAppLoginWithQr({
      authDir,
      createSocket: async ({ onQr }) => {
        onQr?.('fixture')
        return ++created === 1 ? first.sock : makeFakeSocket().sock
      },
    })
    const restart = first.emit({ connection: 'close', lastDisconnect: { error: restartError(515) } })
    try {
      await Bun.sleep(0)
      expect(created).toBe(1)
      const logout = logoutWhatsAppAuth(authDir)
      await Bun.sleep(0)
      expect(fs.existsSync(authDir)).toBe(true)
      ending.resolve()
      await Promise.all([restart, logout])
      expect(created).toBe(1)
      expect(fs.existsSync(authDir)).toBe(false)
      expect(await pollWhatsAppLoginWithQr(start)).toMatchObject({ status: 'expired' })
    } finally {
      ending.resolve()
      await restart
    }
  })

  it.each(['complete', 'logged out', 'expired', 'cancelled'])('waits for socket teardown before reporting login %s', async outcome => {
    const authDir = makeTempAuthDir()
    const ending = Promise.withResolvers<void>()
    const socket = makeFakeSocket(() => ending.promise)
    const start = await startWhatsAppLoginWithQr({
      authDir, force: true,
      createSocket: async ({ onQr }) => {
        onQr?.('fixture')
        return socket.sock
      },
    })
    if (outcome === 'complete' || outcome === 'cancelled') await socket.emit({ connection: 'open' })
    if (outcome === 'logged out') await socket.emit({ connection: 'close', lastDisconnect: { error: restartError(401) } })
    const expired = outcome === 'expired' ? spyOn(Date, 'now').mockReturnValue(Date.now() + 180_000) : undefined
    let reported = false
    const poll = pollWhatsAppLoginWithQr(start).then(result => {
      reported = true
      return result
    })
    try {
      await Bun.sleep(0)
      expect(reported).toBe(false)
      const cancelling = outcome === 'cancelled' ? cancelWhatsAppLogin(authDir) : undefined
      ending.resolve()
      await cancelling
      const result = await poll
      if (outcome === 'complete') expect(result.connected).toBe(true)
      else expect(result).toMatchObject({ connected: false, status: outcome === 'logged out' ? 'error' : 'expired' })
    } finally {
      expired?.mockRestore()
      ending.resolve()
      await poll
    }
  })

  it('closes a delayed replacement socket after its temporary login is retired', async () => {
    const authDir = makeTempAuthDir()
    const first = makeFakeSocket()
    let closed = 0
    const ending = Promise.withResolvers<void>()
    const replacement = makeFakeSocket(() => {
      closed += 1
      return ending.promise
    })
    const connecting = Promise.withResolvers<void>()
    const release = Promise.withResolvers<WhatsAppSocket>()
    let initial = true
    try {
      const start = await startWhatsAppLoginWithQr({
        authDir,
        createSocket: async ({ onQr }) => {
          if (initial) {
            initial = false
            onQr?.('fixture')
            return first.sock
          }
          connecting.resolve()
          return release.promise
        },
      })
      let finished = false
      const restart = first.emit({ connection: 'close', lastDisconnect: { error: restartError(515) } })
        .then(() => { finished = true })
      await connecting.promise
      await logoutWhatsAppAuth(authDir)
      release.resolve(replacement.sock)
      await Bun.sleep(0)
      expect(finished).toBe(false)
      ending.resolve()
      await restart
      expect(closed).toBe(1)
      expect(await pollWhatsAppLoginWithQr(start)).toMatchObject({ connected: false, status: 'expired' })
    } finally {
      release.resolve(replacement.sock)
      ending.resolve()
    }
  })

  it('recreates the socket after post-pairing restart (515) and completes login', async () => {
    const { sockets, createSocket } = makeFakeSocketFactory()
    const authDir = makeTempAuthDir()

    const startPromise = startWhatsAppLoginWithQr({ authDir, createSocket })
    await waitFor(() => sockets.length === 1)
    await sockets[0].emit({ qr: 'qr-1' })
    const start = await startPromise
    expect(start.qr).toBe('qr-1')

    // Scan succeeds -> Baileys closes the socket with DisconnectReason.restartRequired (515).
    await sockets[0].emit({
      connection: 'close',
      lastDisconnect: { error: restartError(515) },
    })

    // The login flow must recreate the socket instead of failing.
    await waitFor(() => sockets.length === 2)
    await sockets[1].emit({ connection: 'open' })

    const poll = await pollWhatsAppLoginWithQr({ sessionKey: start.sessionKey })
    expect(poll.connected).toBe(true)
    if (poll.connected) {
      expect(poll.accountJid).toBe('8613800000000:1@s.whatsapp.net')
      expect(poll.authDir).toBe(path.resolve(authDir))
    }
  })

  it('recreates the socket after QR timeout (408) and serves a fresh QR', async () => {
    const { sockets, createSocket } = makeFakeSocketFactory()
    const authDir = makeTempAuthDir()

    const startPromise = startWhatsAppLoginWithQr({ authDir, createSocket })
    await waitFor(() => sockets.length === 1)
    await sockets[0].emit({ qr: 'qr-1' })
    const start = await startPromise

    await sockets[0].emit({
      connection: 'close',
      lastDisconnect: { error: restartError(408) },
    })

    await waitFor(() => sockets.length === 2)
    await sockets[1].emit({ qr: 'qr-2' })

    const poll = await pollWhatsAppLoginWithQr({ sessionKey: start.sessionKey })
    expect(poll.connected).toBe(false)
    if (!poll.connected) {
      expect(poll.status).toBe('waiting')
      expect(poll.qr).toBe('qr-2')
    }
  })

  it('reports an error when the connection closes with a non-restart status', async () => {
    const { sockets, createSocket } = makeFakeSocketFactory()
    const authDir = makeTempAuthDir()

    const startPromise = startWhatsAppLoginWithQr({ authDir, createSocket })
    await waitFor(() => sockets.length === 1)
    await sockets[0].emit({ qr: 'qr-1' })
    const start = await startPromise

    await sockets[0].emit({
      connection: 'close',
      lastDisconnect: { error: restartError(500) },
    })

    const poll = await pollWhatsAppLoginWithQr({ sessionKey: start.sessionKey })
    expect(poll.connected).toBe(false)
    if (!poll.connected) {
      expect(poll.status).toBe('error')
      expect(poll.message).toContain('connection closed')
    }
    expect(sockets.length).toBe(1)
  })

  it('reports logged out instead of restarting', async () => {
    const { sockets, createSocket } = makeFakeSocketFactory()
    const authDir = makeTempAuthDir()

    const startPromise = startWhatsAppLoginWithQr({ authDir, createSocket })
    await waitFor(() => sockets.length === 1)
    await sockets[0].emit({ qr: 'qr-1' })
    const start = await startPromise

    await sockets[0].emit({
      connection: 'close',
      lastDisconnect: { error: restartError(401) },
    })

    const poll = await pollWhatsAppLoginWithQr({ sessionKey: start.sessionKey })
    expect(poll.connected).toBe(false)
    if (!poll.connected) {
      expect(poll.status).toBe('error')
      expect(poll.message).toContain('logged out')
    }
    expect(sockets.length).toBe(1)
  })

  it('stops restarting after the restart limit and reports an error', async () => {
    const { sockets, createSocket } = makeFakeSocketFactory()
    const authDir = makeTempAuthDir()

    const startPromise = startWhatsAppLoginWithQr({ authDir, createSocket })
    await waitFor(() => sockets.length === 1)
    await sockets[0].emit({ qr: 'qr-1' })
    const start = await startPromise

    for (let i = 0; i < 5; i++) {
      await sockets[i].emit({
        connection: 'close',
        lastDisconnect: { error: restartError(408) },
      })
      await waitFor(() => sockets.length === i + 2)
    }
    await sockets[5].emit({
      connection: 'close',
      lastDisconnect: { error: restartError(408) },
    })

    const poll = await pollWhatsAppLoginWithQr({ sessionKey: start.sessionKey })
    expect(poll.connected).toBe(false)
    if (!poll.connected) {
      expect(poll.status).toBe('error')
    }
    expect(sockets.length).toBe(6)
  })
})
