import { describe, expect, it, spyOn } from 'bun:test'
import { EventEmitter } from 'node:events'
import * as baileys from '@whiskeysockets/baileys'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import * as migration from '../../common/migration-lifecycle.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  clearWhatsAppAuth,
  closeWhatsAppSocket,
  createWhatsAppSocket,
  getWhatsAppDisconnectStatus,
  hasWhatsAppAuth,
  isWhatsAppLoggedOut,
  waitForWhatsAppCredsSave,
} from '../session.js'
import type { WhatsAppSocket } from '../session.js'

const { AdapterMigrationLifecycle, adapterMigrationLifecycle } = migration

function makeTempAuthDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wa-session-test-'))
}

describe('whatsapp session helpers', () => {
  it('ignores a directory or alias in place of the credentials file', () => {
    const authDir = makeTempAuthDir()
    try {
      const credentials = path.join(authDir, 'creds.json')
      fs.mkdirSync(credentials)
      expect(hasWhatsAppAuth(authDir)).toBe(false)
      fs.rmdirSync(credentials)
      fs.writeFileSync(path.join(authDir, 'other.json'), '{}')
      fs.symlinkSync(path.join(authDir, 'other.json'), credentials)
      expect(hasWhatsAppAuth(authDir)).toBe(false)
    } finally { clearWhatsAppAuth(authDir) }
  })
  it('detects and clears persisted auth credentials', () => {
    const authDir = makeTempAuthDir()

    expect(hasWhatsAppAuth(authDir)).toBe(false)

    fs.writeFileSync(path.join(authDir, 'creds.json'), '{}')
    expect(hasWhatsAppAuth(authDir)).toBe(true)

    clearWhatsAppAuth(authDir)
    expect(fs.existsSync(authDir)).toBe(false)
  })

  it('extracts disconnect status from Baileys and direct error shapes', () => {
    expect(getWhatsAppDisconnectStatus({ output: { statusCode: 401 } })).toBe(401)
    expect(getWhatsAppDisconnectStatus({ statusCode: 515 })).toBe(515)
    expect(getWhatsAppDisconnectStatus({ output: { statusCode: '401' } })).toBeUndefined()
    expect(getWhatsAppDisconnectStatus(null)).toBeUndefined()
    expect(isWhatsAppLoggedOut({ output: { statusCode: 401 } })).toBe(true)
    expect(isWhatsAppLoggedOut({ output: { statusCode: 515 } })).toBe(false)
  })

  it('closes sockets best-effort with a reason', async () => {
    let received: Error | undefined
    const sock = {
      end: (error?: Error) => {
        received = error
      },
    } as unknown as WhatsAppSocket

    await closeWhatsAppSocket(sock, 'test close')
    expect(received?.message).toBe('test close')

    await expect(closeWhatsAppSocket({} as WhatsAppSocket)).resolves.toBeUndefined()
    await expect(closeWhatsAppSocket({
      end: () => {
        throw new Error('already closed')
      },
    } as unknown as WhatsAppSocket)).resolves.toBeUndefined()
  })

  it('waits for asynchronous socket teardown and handles a rejected end', async () => {
    const ending = Promise.withResolvers<void>()
    const socket = { end: () => ending.promise } as unknown as WhatsAppSocket
    let finished = false
    const closing = closeWhatsAppSocket(socket).then(() => { finished = true })
    try {
      await Promise.resolve()
      expect(finished).toBe(false)
      ending.reject(new Error('already closed'))
      await closing
      expect(finished).toBe(true)
    } finally {
      ending.resolve()
      await closing
    }
  })

  it('waits for an SDK-initiated close that a second end would skip', async () => {
    const events = new EventEmitter()
    const socket = { getStatus: () => 'closing', ev: events, end: async () => {} } as unknown as WhatsAppSocket
    let finished = false
    const closing = closeWhatsAppSocket(socket).then(() => { finished = true })
    try {
      events.emit('connection.update', { isOnline: false })
      await Bun.sleep(0)
      expect(finished).toBe(false)
    } finally {
      events.emit('connection.update', { connection: 'close' })
      await closing
    }
    expect(events.listenerCount('connection.update')).toBe(0)
  })

  it('reports a rejected socket end through the migration barrier', async () => {
    const lifecycle = new AdapterMigrationLifecycle()
    const track = spyOn(adapterMigrationLifecycle, 'track').mockImplementation(operation => lifecycle.track(operation))
    const socket = { end: async () => { throw new Error('fixture close failed') } } as unknown as WhatsAppSocket
    try {
      lifecycle.registerShutdown(() => closeWhatsAppSocket(socket))
      await expect(lifecycle.quiesce()).rejects.toThrow('fixture close failed')
    } finally {
      track.mockRestore()
    }
  })

  it.each(['active', 'starting', 'logged out', 'reconnecting'])('waits for socket end and its final credential save during shutdown while %s', async phase => {
    const root = makeTempAuthDir()
    const authDir = path.join(root, 'whatsapp-auth', 'default')
    const env = createSandboxedTestEnvironment(root, {
      CLAUDE_CONFIG_DIR: root, WHATSAPP_AUTH_DIR: authDir, ADAPTER_SERVER_URL: 'ws://127.0.0.1:1',
      ECHOFLOW_LOCAL_ACCESS_TOKEN: 'fixture-token',
    })
    const saved = new Map(Object.keys(env).map(key => [key, process.env[key]]))
    const creating = Promise.withResolvers<void>()
    const connect = Promise.withResolvers<void>()
    const ending = Promise.withResolvers<void>()
    const saving = Promise.withResolvers<void>()
    const events = new EventEmitter()
    const credentials = path.join(authDir, 'creds.json')
    const lifecycle = new AdapterMigrationLifecycle()
    const shutdown = spyOn(migration, 'registerAdapterShutdown').mockImplementation(lifecycle.registerShutdown.bind(lifecycle))
    const track = spyOn(adapterMigrationLifecycle, 'track').mockImplementation(operation => lifecycle.track(operation))
    const exit = spyOn(process, 'exit').mockImplementation((() => {}) as never)
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const auth = spyOn(baileys, 'useMultiFileAuthState').mockResolvedValue({
      state: { creds: {} as baileys.AuthenticationCreds, keys: { get: async () => ({}), set: async () => {} } },
      saveCreds: async () => {
        await saving.promise
        fs.writeFileSync(credentials, '{"saved":true}')
      },
    })
    const version = spyOn(baileys, 'fetchLatestBaileysVersion').mockImplementation(async () => {
      creating.resolve()
      await connect.promise
      return { version: [2, 3, 4] as baileys.WAVersion, isLatest: true }
    })
    const socket = spyOn(baileys, 'makeWASocket').mockReturnValue({
      ev: events, ws: new EventEmitter(),
      end: async () => {
        await ending.promise
        if (phase === 'logged out' || phase === 'reconnecting') return
        events.emit('creds.update', {})
        events.emit('connection.update', { connection: 'close' })
        events.emit('messages.upsert', { type: 'notify', messages: [] })
      },
    } as unknown as WhatsAppSocket)
    let runtime: typeof import('../runtime.js') | undefined
    let startup: Promise<void> | undefined
    try {
      Object.assign(process.env, env)
      fs.mkdirSync(authDir, { recursive: true })
      fs.writeFileSync(credentials, '{"fixture":true}')
      runtime = await import(`../runtime.ts?fixture=${encodeURIComponent(root)}`) as typeof import('../runtime.js')
      startup = runtime.startWhatsAppAdapter()
      await creating.promise
      if (phase !== 'starting') {
        connect.resolve()
        await startup
      }
      if (phase === 'logged out' || phase === 'reconnecting') {
        const statusCode = phase === 'logged out' ? 401 : 408
        events.emit('creds.update', {})
        events.emit('connection.update', { connection: 'close', lastDisconnect: { error: { statusCode } } })
        await Bun.sleep(0)
        expect(exit).not.toHaveBeenCalled()
        expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('Reconnecting'))
        saving.resolve()
        await Bun.sleep(0)
        if (phase === 'logged out') expect(exit).toHaveBeenCalledWith(1)
        else expect(warn).toHaveBeenCalledWith(expect.stringContaining('Reconnecting'))
        expect(fs.readFileSync(credentials, 'utf8')).toBe('{"saved":true}')
        return
      }
      let stopped = false
      const stopping = lifecycle.quiesce().then(() => { stopped = true })
      connect.resolve()
      await Bun.sleep(0)
      expect(stopped).toBe(false)
      ending.resolve()
      await Bun.sleep(0)
      expect(stopped).toBe(false)
      saving.resolve()
      await stopping
      expect(exit).not.toHaveBeenCalled()
      expect(fs.readFileSync(credentials, 'utf8')).toBe('{"saved":true}')
    } finally {
      connect.resolve()
      ending.resolve()
      saving.resolve()
      await Promise.allSettled([lifecycle.quiesce(), startup])
      await waitForWhatsAppCredsSave(authDir)
      runtime?.bridge.destroy()
      runtime?.dedup.destroy()
      for (const spy of [socket, version, auth, warn, exit, track, shutdown]) spy.mockRestore()
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      clearWhatsAppAuth(root)
    }
  })

  it('returns immediately when no credential save is queued', async () => {
    const authDir = makeTempAuthDir()
    try { await expect(waitForWhatsAppCredsSave(authDir)).resolves.toBeUndefined() } finally { fs.rmSync(authDir, { recursive: true, force: true }) }
  })

  it('drains queued credentials and signal-key writes from the actual socket binding before migration', async () => {
    const authDir = makeTempAuthDir()
    const lifecycle = new AdapterMigrationLifecycle()
    const events = new EventEmitter()
    let releaseCreds!: () => void
    let releaseKeys!: () => void
    const pendingCreds = new Promise<void>(resolve => { releaseCreds = resolve })
    const pendingKeys = new Promise<void>(resolve => { releaseKeys = resolve })
    let saves = 0
    let authKeys: any
    fs.writeFileSync(path.join(authDir, 'creds.json'), '{"old":true}')
    const auth = spyOn(baileys, 'useMultiFileAuthState').mockResolvedValue({
      state: { creds: {} as any, keys: { get: async () => ({}), set: async () => { await pendingKeys } } },
      saveCreds: async () => {
        if (++saves === 1) await pendingCreds
        fs.writeFileSync(path.join(authDir, 'creds.json'), JSON.stringify({ saves }))
      },
    })
    const version = spyOn(baileys, 'fetchLatestBaileysVersion').mockResolvedValue({ version: [2, 3, 4], isLatest: true })
    const socket = spyOn(baileys, 'makeWASocket').mockImplementation((options: any) => {
      authKeys = options.auth.keys
      return { ev: events, ws: new EventEmitter() } as any
    })
    const track = spyOn(adapterMigrationLifecycle, 'track').mockImplementation(operation => lifecycle.track(operation))
    try {
      await createWhatsAppSocket({ authDir })
      events.emit('creds.update', {})
      events.emit('creds.update', {})
      const keys = authKeys.set({ 'pre-key': { 'fixture-key': { data: 'fixture' } } })
      lifecycle.registerShutdown(() => waitForWhatsAppCredsSave(authDir))
      let drained = false
      const stopping = lifecycle.quiesce().then(() => { drained = true })
      await Promise.resolve()
      expect(drained).toBe(false)
      releaseCreds()
      await waitForWhatsAppCredsSave(authDir)
      expect(saves).toBe(2)
      expect(drained).toBe(false)
      releaseKeys()
      await Promise.all([keys, stopping])
      expect(JSON.parse(fs.readFileSync(path.join(authDir, 'creds.json'), 'utf8'))).toEqual({ saves: 2 })
      expect(fs.existsSync(path.join(authDir, 'creds.json.bak'))).toBe(true)
    } finally {
      releaseCreds()
      releaseKeys()
      for (const spy of [track, socket, version, auth]) spy.mockRestore()
      await waitForWhatsAppCredsSave(authDir)
      fs.rmSync(authDir, { recursive: true, force: true })
    }
  })

  it('keeps the migration barrier pending for a credential save that has not started yet', async () => {
    const authDir = makeTempAuthDir()
    const lifecycle = new AdapterMigrationLifecycle()
    const events = new EventEmitter()
    let first!: () => void
    let second!: () => void
    const pending = [new Promise<void>(resolve => { first = resolve }), new Promise<void>(resolve => { second = resolve })]
    let saves = 0
    const auth = spyOn(baileys, 'useMultiFileAuthState').mockResolvedValue({
      state: { creds: {} as any, keys: { get: async () => ({}), set: async () => {} } },
      saveCreds: async () => {
        await pending[saves++]
        fs.writeFileSync(path.join(authDir, 'creds.json'), JSON.stringify({ saves }))
      },
    })
    const version = spyOn(baileys, 'fetchLatestBaileysVersion').mockResolvedValue({ version: [2, 3, 4], isLatest: true })
    const socket = spyOn(baileys, 'makeWASocket').mockReturnValue({ ev: events, ws: new EventEmitter() } as any)
    const track = spyOn(adapterMigrationLifecycle, 'track').mockImplementation(operation => lifecycle.track(operation))
    let stopping: Promise<void> | undefined
    try {
      await createWhatsAppSocket({ authDir })
      events.emit('creds.update', {})
      events.emit('creds.update', {})
      await Promise.resolve()
      expect(saves).toBe(1)
      let drained = false
      stopping = lifecycle.quiesce().then(() => { drained = true })
      first()
      for (let tick = 0; tick < 15; tick++) await Promise.resolve()
      expect(saves).toBe(2)
      expect(drained).toBe(false)
      second()
      await stopping
      expect(drained).toBe(true)
    } finally {
      first()
      second()
      await stopping
      await waitForWhatsAppCredsSave(authDir)
      for (const spy of [track, socket, version, auth]) spy.mockRestore()
      fs.rmSync(authDir, { recursive: true, force: true })
    }
  })
})
