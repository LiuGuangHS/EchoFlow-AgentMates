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
  whatsAppDirectoryId,
  withWhatsAppAuthLock,
} from '../session.js'
import type { WhatsAppSocket } from '../session.js'
import { cancelWhatsAppLogin, pollWhatsAppLoginWithQr, startWhatsAppLoginWithQr } from '../protocol.js'

const { AdapterMigrationLifecycle, adapterMigrationLifecycle } = migration

function makeTempAuthDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wa-session-test-'))
}

const account = '15550100001@s.whatsapp.net'
const device = '15550100001:7@c.us'
const otherAccount = '15550100002@s.whatsapp.net'

function linkedCredentials(id = device) {
  const creds = baileys.initAuthCreds()
  creds.me = { id }
  return JSON.stringify(creds, baileys.BufferJSON.replacer)
}

// Exercise the installed SDK's disk reader and writer. Stub the two network boundaries.
function localTransport() {
  const events = new EventEmitter()
  const version = spyOn(baileys, 'fetchLatestBaileysVersion').mockResolvedValue({ version: [2, 3, 4], isLatest: true })
  const socket = spyOn(baileys, 'makeWASocket').mockImplementation(({ auth }) => ({
    user: auth.creds.me, ev: events, ws: new EventEmitter(),
  }) as unknown as WhatsAppSocket)
  return {
    events, version, socket,
    restore() {
      socket.mockRestore()
      version.mockRestore()
    },
  }
}

describe('whatsapp session helpers', () => {
  it.each(['save failed', 'logged out', 'disconnected'])('refuses a QR success after opening when %s', async reason => {
    const authDir = makeTempAuthDir()
    const primary = path.join(authDir, 'creds.json')
    const original = linkedCredentials()
    const transport = localTransport()
    try {
      fs.writeFileSync(primary, original)
      const login = await startWhatsAppLoginWithQr({
        authDir,
        createSocket: async options => {
          const socket = await createWhatsAppSocket(options)
          options.onQr?.('fixture')
          if (reason === 'save failed') {
            socket.end = async () => {
              fs.mkdirSync(primary + '.tmp')
              transport.events.emit('creds.update', {})
            }
          }
          return socket
        },
      })
      transport.events.emit('connection.update', { connection: 'open' })
      await waitForWhatsAppCredsSave(authDir)
      if (reason !== 'save failed') {
        const statusCode = reason === 'logged out' ? 401 : 408
        transport.events.emit('connection.update', { connection: 'close', lastDisconnect: { error: { statusCode } } })
      }
      const result = await pollWhatsAppLoginWithQr(login)
      expect(fs.readFileSync(primary, 'utf8') === original).toBe(true)
      expect(result).toMatchObject({ connected: false, status: 'error' })
      expect(await pollWhatsAppLoginWithQr(login)).toMatchObject({ status: 'expired' })
    } finally {
      await cancelWhatsAppLogin(authDir)
      transport.restore()
      clearWhatsAppAuth(authDir)
    }
  })

  it('uses the configured account only for the matching desktop sidecar backup path', () => {
    const root = makeTempAuthDir()
    const original = process.env.CLAUDE_CONFIG_DIR
    const originalDirectory = process.env.WHATSAPP_AUTH_DIR
    const originalAccount = process.env.WHATSAPP_ACCOUNT_JID
    try {
      process.env.CLAUDE_CONFIG_DIR = root
      delete process.env.WHATSAPP_AUTH_DIR
      delete process.env.WHATSAPP_ACCOUNT_JID
      const authDir = path.join(root, 'whatsapp-auth', 'default')
      const other = path.join(root, 'other')
      fs.writeFileSync(path.join(root, 'adapters.json'), JSON.stringify({ whatsapp: { accountJid: account } }))
      for (const directory of [authDir, other]) {
        fs.mkdirSync(directory, { recursive: true })
        fs.writeFileSync(path.join(directory, 'creds.json.bak'), linkedCredentials())
      }
      expect(hasWhatsAppAuth(authDir)).toBe(true)
      expect(hasWhatsAppAuth(other)).toBe(false)
      expect(hasWhatsAppAuth(authDir, '')).toBe(false)
      expect(hasWhatsAppAuth(authDir, otherAccount)).toBe(false)
      expect(fs.readdirSync(authDir)).toEqual(['creds.json.bak'])
      process.env.WHATSAPP_AUTH_DIR = other
      expect(hasWhatsAppAuth(other)).toBe(false)
      expect(hasWhatsAppAuth(authDir)).toBe(false)
      process.env.WHATSAPP_ACCOUNT_JID = account
      expect(hasWhatsAppAuth(other)).toBe(true)
    } finally {
      if (originalDirectory === undefined) delete process.env.WHATSAPP_AUTH_DIR
      else process.env.WHATSAPP_AUTH_DIR = originalDirectory
      if (originalAccount === undefined) delete process.env.WHATSAPP_ACCOUNT_JID
      else process.env.WHATSAPP_ACCOUNT_JID = originalAccount
      if (original === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = original
      clearWhatsAppAuth(root)
    }
  })

  it.each([
    ['another account', account, () => linkedCredentials(otherAccount)],
    ['no established account', undefined, () => linkedCredentials()],
    ['a malformed expected account', 'invalid', () => linkedCredentials()],
    ['an incomplete backup', account, () => JSON.stringify({ me: { id: device } })],
    ['a missing referenced key', account, () => JSON.stringify({ ...JSON.parse(linkedCredentials()), myAppStateKeyId: '/+8=' })],
  ] as const)('rejects credential fallback with %s before connecting and preserves both files', async (_, expectedAccountJid, fixture) => {
    const authDir = makeTempAuthDir()
    const transport = localTransport()
    try {
      const primary = path.join(authDir, 'creds.json')
      const backup = fixture()
      fs.writeFileSync(primary, '{"torn":')
      fs.writeFileSync(`${primary}.bak`, backup)
      await expect(createWhatsAppSocket({ authDir, expectedAccountJid })).rejects.toThrow()
      expect(transport.version).not.toHaveBeenCalled()
      expect(transport.socket).not.toHaveBeenCalled()
      expect(fs.readFileSync(primary, 'utf8')).toBe('{"torn":')
      expect(fs.readFileSync(`${primary}.bak`, 'utf8') === backup).toBe(true)
    } finally {
      transport.restore()
      clearWhatsAppAuth(authDir)
    }
  })

  it.each(['missing', 'torn', 'truncated UTF-8'])('restores a %s primary for the configured account and keeps the original through SDK rotation', async condition => {
    const root = makeTempAuthDir()
    const authDir = path.join(root, 'whatsapp-auth', 'default')
    const primary = path.join(authDir, 'creds.json')
    const backup = linkedCredentials()
    const transport = localTransport()
    const previous = process.env.CLAUDE_CONFIG_DIR
    try {
      process.env.CLAUDE_CONFIG_DIR = root
      fs.mkdirSync(authDir, { recursive: true })
      const torn = condition === 'torn' ? Buffer.from('{"torn":') : Buffer.from('{"text":"中').subarray(0, -1)
      if (condition !== 'missing') fs.writeFileSync(primary, torn)
      fs.writeFileSync(`${primary}.bak`, backup)
      expect(hasWhatsAppAuth(authDir, account)).toBe(true)
      const socket = await createWhatsAppSocket({ authDir, expectedAccountJid: account })
      expect(socket.user?.id).toBe(device)
      expect(fs.readFileSync(primary, 'utf8') === backup).toBe(true)
      expect(fs.readFileSync(`${primary}.bak`, 'utf8') === backup).toBe(true)
      if (process.platform !== 'win32') expect(fs.statSync(primary).mode & 0o777).toBe(0o600)
      transport.events.emit('creds.update', {})
      await waitForWhatsAppCredsSave(authDir)
      expect(fs.readFileSync(`${primary}.bak`, 'utf8') === backup).toBe(true)
      expect((await baileys.useMultiFileAuthState(authDir)).state.creds.me?.id).toBe(device)
      const retained = fs.readdirSync(path.dirname(authDir)).filter(name => name.startsWith('.backup-'))
      expect(retained).toHaveLength(condition === 'missing' ? 0 : 1)
      if (condition !== 'missing') {
        expect(fs.readFileSync(path.join(authDir, '..', retained[0]!, 'creds.json'))).toEqual(torn)
      }
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = previous
      transport.restore()
      clearWhatsAppAuth(root)
    }
  })

  it('refuses a lossy UTF-8 primary that the SDK still parses instead of selecting the backup', async () => {
    const authDir = makeTempAuthDir()
    const transport = localTransport()
    const primary = path.join(authDir, 'creds.json')
    const backup = linkedCredentials()
    const bytes = Buffer.from(JSON.stringify({ ...JSON.parse(linkedCredentials()), note: 'fixture' }))
    bytes[bytes.lastIndexOf('fixture')] = 0xff
    try {
      fs.writeFileSync(primary, bytes)
      fs.writeFileSync(primary + '.bak', backup)
      await expect(createWhatsAppSocket({ authDir, expectedAccountJid: account })).rejects.toThrow()
      expect(transport.version).not.toHaveBeenCalled()
      expect(fs.readFileSync(primary).equals(bytes)).toBe(true)
      expect(fs.readFileSync(primary + '.bak', 'utf8') === backup).toBe(true)
    } finally {
      transport.restore()
      clearWhatsAppAuth(authDir)
    }
  })

  it.each(['set', 'delete', 'clear', 'creds'])('blocks a late SDK %s against a replacement directory even with identical credentials', async action => {
    const root = makeTempAuthDir()
    const authDir = path.join(root, 'whatsapp-auth', 'default')
    const previous = process.env.CLAUDE_CONFIG_DIR
    const transport = localTransport()
    const warning = spyOn(console, 'warn').mockImplementation(() => {})
    const primary = path.join(authDir, 'creds.json')
    const key = path.join(authDir, 'session-fixture.json')
    const original = linkedCredentials()
    let saveFailures = 0
    try {
      process.env.CLAUDE_CONFIG_DIR = root
      fs.mkdirSync(authDir, { recursive: true })
      fs.writeFileSync(primary, original)
      await createWhatsAppSocket({ authDir, expectedAccountJid: account, onCredsSaveError: () => { saveFailures++ } })
      const keys = transport.socket.mock.calls[0]![0].auth.keys
      await keys.set({ session: { fixture: Buffer.from('before') } })
      expect(fs.existsSync(key)).toBe(true)
      const before = whatsAppDirectoryId(authDir)
      const lock = path.join(root, 'whatsapp-auth.lock')
      const after = await withWhatsAppAuthLock(authDir, async () => {
        expect(fs.lstatSync(lock).isDirectory()).toBe(true)
        fs.renameSync(authDir, path.join(root, 'previous'))
        fs.mkdirSync(authDir)
        fs.writeFileSync(primary, original)
        fs.writeFileSync(key, 'replacement')
        return whatsAppDirectoryId(authDir)
      })
      expect(fs.existsSync(lock)).toBe(false)
      expect(after).toBeDefined()
      expect(after).not.toBe(before)
      await expect(createWhatsAppSocket({ authDir, expectedDirectoryId: before })).rejects.toThrow('directory changed')
      if (action === 'creds') {
        transport.events.emit('creds.update', {})
        await waitForWhatsAppCredsSave(authDir)
        expect(saveFailures).toBe(1)
      } else {
        const write = action === 'clear' ? keys.clear!() : keys.set({ session: { fixture: action === 'set' ? Buffer.from('late') : null } })
        await expect(Promise.resolve(write)).rejects.toThrow()
      }
      expect(fs.readFileSync(key, 'utf8')).toBe('replacement')
      expect(fs.readFileSync(primary, 'utf8') === original).toBe(true)
      expect(fs.readdirSync(authDir).sort()).toEqual(['creds.json', 'session-fixture.json'])
    } finally {
      warning.mockRestore()
      transport.restore()
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = previous
      clearWhatsAppAuth(root)
    }
  })

  it('leaves both files untouched if the primary is replaced during SDK credential loading', async () => {
    const authDir = makeTempAuthDir()
    const primary = path.join(authDir, 'creds.json')
    const backup = linkedCredentials()
    const replacement = linkedCredentials(otherAccount)
    const transport = localTransport()
    const load = baileys.useMultiFileAuthState
    const reader = spyOn(baileys, 'useMultiFileAuthState').mockImplementation(async directory => {
      const auth = await load(directory)
      fs.writeFileSync(primary, replacement)
      return auth
    })
    try {
      fs.writeFileSync(primary, '{"torn":')
      fs.writeFileSync(`${primary}.bak`, backup)
      await expect(createWhatsAppSocket({ authDir, expectedAccountJid: account })).rejects.toThrow()
      expect(transport.version).not.toHaveBeenCalled()
      expect(fs.readFileSync(primary, 'utf8') === replacement).toBe(true)
      expect(fs.readFileSync(`${primary}.bak`, 'utf8') === backup).toBe(true)
    } finally {
      reader.mockRestore()
      transport.restore()
      clearWhatsAppAuth(authDir)
    }
  })

  it.each(['primary', 'backup', 'staging failure', 'live account'])('preserves credentials on a late or failed save: %s', async reason => {
    const authDir = makeTempAuthDir()
    const primary = path.join(authDir, 'creds.json')
    const backup = `${primary}.bak`
    const transport = localTransport()
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      fs.writeFileSync(primary, linkedCredentials())
      fs.writeFileSync(backup, linkedCredentials(account))
      const socket = await createWhatsAppSocket({ authDir, expectedAccountJid: account })
      if (reason === 'primary') fs.writeFileSync(primary, linkedCredentials(otherAccount))
      if (reason === 'backup') fs.writeFileSync(backup, linkedCredentials(otherAccount))
      if (reason === 'staging failure') fs.mkdirSync(`${primary}.tmp`)
      if (reason === 'live account') socket.user!.id = otherAccount
      const before = [primary, backup].map(file => fs.readFileSync(file))
      transport.events.emit('creds.update', {})
      await waitForWhatsAppCredsSave(authDir)
      expect(fs.readFileSync(primary).equals(before[0]!)).toBe(true)
      expect(fs.readFileSync(backup).equals(before[1]!)).toBe(true)
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
      transport.restore()
      clearWhatsAppAuth(authDir)
    }
  })

  it.each([
    ['another linked account', (): string => linkedCredentials(otherAccount)],
    ['an unrecognized object', (): string => '{}'],
    ['another unfinished login', (): string => JSON.stringify(baileys.initAuthCreds(), baileys.BufferJSON.replacer)],
  ] as const)('rejects %s in the backup before ordinary saves can rotate it away', async (_, makeBackup) => {
    const authDir = makeTempAuthDir()
    const transport = localTransport()
    try {
      const primary = path.join(authDir, 'creds.json')
      const backup = makeBackup()
      fs.writeFileSync(primary, linkedCredentials())
      fs.writeFileSync(`${primary}.bak`, backup)
      await expect(createWhatsAppSocket({ authDir, expectedAccountJid: account })).rejects.toThrow()
      expect(transport.socket).not.toHaveBeenCalled()
      expect(fs.readFileSync(`${primary}.bak`, 'utf8') === backup).toBe(true)
    } finally {
      transport.restore()
      clearWhatsAppAuth(authDir)
    }
  })

  it('allows a QR restart after Baileys rotates the same pre-link credentials without me.id', async () => {
    const authDir = makeTempAuthDir()
    const transport = localTransport()
    try {
      const auth = await baileys.useMultiFileAuthState(authDir)
      await auth.saveCreds()
      auth.state.creds.me = { id: device }
      await auth.saveCreds()
      const socket = await createWhatsAppSocket({ authDir, onQr: () => {} })
      expect(socket.user?.id).toBe(device)
      transport.events.emit('creds.update', {})
      await waitForWhatsAppCredsSave(authDir)
      expect(JSON.parse(fs.readFileSync(path.join(authDir, 'creds.json.bak'), 'utf8')).me.id).toBe(device)
    } finally {
      transport.restore()
      clearWhatsAppAuth(authDir)
    }
  })

  it('retires a running bridge if the linked account changes on disk before reconnect', async () => {
    const root = makeTempAuthDir()
    const authDir = path.join(root, 'whatsapp-auth', 'default')
    const primary = path.join(authDir, 'creds.json')
    const env = createSandboxedTestEnvironment(root, {
      CLAUDE_CONFIG_DIR: root, WHATSAPP_AUTH_DIR: authDir, WHATSAPP_ACCOUNT_JID: account,
      ADAPTER_SERVER_URL: 'ws://127.0.0.1:1', ECHOFLOW_LOCAL_ACCESS_TOKEN: 'fixture-token',
    })
    const saved = new Map(Object.keys(env).map(key => [key, process.env[key]]))
    const transport = localTransport()
    const lifecycle = new AdapterMigrationLifecycle()
    const shutdown = spyOn(migration, 'registerAdapterShutdown').mockImplementation(lifecycle.registerShutdown.bind(lifecycle))
    const exit = spyOn(process, 'exit').mockImplementation((() => {}) as never)
    const chat = '101@s.whatsapp.net'
    let runtime: typeof import('../runtime.js') | undefined
    try {
      Object.assign(process.env, env)
      fs.mkdirSync(authDir, { recursive: true })
      fs.writeFileSync(`${primary}.bak`, linkedCredentials())
      runtime = await import(`../runtime.ts?fixture=${encodeURIComponent(root)}`) as typeof import('../runtime.js')
      await runtime.startWhatsAppAdapter()
      expect(exit).not.toHaveBeenCalled()
      expect(transport.socket).toHaveBeenCalledTimes(1)
      runtime.sessionStore.set(chat, 'original', root)
      runtime.bridge.onServerMessage(chat, () => {})
      expect(runtime.bridge.hasSession(chat)).toBe(true)
      const replacement = linkedCredentials(otherAccount)
      fs.writeFileSync(primary, replacement)
      transport.events.emit('connection.update', { connection: 'close', lastDisconnect: { error: { statusCode: 408 } } })
      await Bun.sleep(0)
      await Bun.sleep(1100)
      expect(runtime.bridge.hasSession(chat)).toBe(false)
      expect(() => runtime!.sessionStore.get(chat)).toThrow()
      expect(transport.socket).toHaveBeenCalledTimes(1)
      expect(fs.readFileSync(primary, 'utf8') === replacement).toBe(true)
    } finally {
      await lifecycle.quiesce()
      runtime?.bridge.destroy()
      runtime?.dedup.destroy()
      transport.restore()
      shutdown.mockRestore()
      exit.mockRestore()
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      clearWhatsAppAuth(root)
    }
  })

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
    fs.writeFileSync(path.join(authDir, 'creds.json'), '{"saves":0}')
    const disk = await baileys.useMultiFileAuthState(authDir)
    const auth = spyOn(baileys, 'useMultiFileAuthState').mockResolvedValue({
      state: { creds: disk.state.creds, keys: { get: async () => ({}), set: async () => { await pendingKeys } } },
      saveCreds: async () => {
        if (++saves === 1) await pendingCreds
        Object.assign(disk.state.creds, { saves })
        await disk.saveCreds()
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
      expect(JSON.parse(fs.readFileSync(path.join(authDir, 'creds.json.bak'), 'utf8'))).toEqual({ saves: 1 })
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
