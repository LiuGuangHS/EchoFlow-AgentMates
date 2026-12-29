import * as fs from 'node:fs'
import { LEGACY_WHATSAPP_BROWSER } from '../../src/shared/brandCompatibility.js'
import { getEchoFlowConfigDir } from '../../src/utils/echoFlowConfigRoot.js'
import { getWhatsAppBackupAccount } from '../common/config.js'
import { adapterMigrationLifecycle } from '../common/migration-lifecycle.js'
import * as path from 'node:path'
import {
  BufferJSON,
  type AuthenticationCreds,
  type ConnectionState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  makeWASocket,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys'
import { hasSyncKeyBytes, hasWhatsAppAuthCandidate, isWhatsAppAuthFile, matchesWhatsAppCredentials, normalizeAccountJid } from './storageAdoption.js'

export type WhatsAppSocket = ReturnType<typeof makeWASocket>

export class WhatsAppAccountChangedError extends Error {}

const CREDS_FILE = 'creds.json'
const CREDS_BACKUP_FILE = 'creds.json.bak'
const LOGGED_OUT_STATUS = DisconnectReason?.loggedOut ?? 401

const credsSaveQueues = new Map<string, Promise<void>>()

export function hasWhatsAppAuth(authDir: string, expectedAccountJid?: string): boolean {
  try {
    return hasWhatsAppAuthCandidate(authDir, () => expectedAccountJid ?? getWhatsAppBackupAccount(authDir))
  } catch {
    return false
  }
}

export function clearWhatsAppAuth(authDir: string): void {
  fs.rmSync(authDir, { recursive: true, force: true })
}

export function getWhatsAppDisconnectStatus(error: unknown): number | undefined {
  const candidate = error as {
    output?: { statusCode?: unknown }
    statusCode?: unknown
  } | null
  const status = candidate?.output?.statusCode ?? candidate?.statusCode
  return typeof status === 'number' ? status : undefined
}

export function isWhatsAppLoggedOut(error: unknown): boolean {
  return getWhatsAppDisconnectStatus(error) === LOGGED_OUT_STATUS
}

export async function createWhatsAppSocket(options: {
  authDir: string
  expectedAccountJid?: string
  onQr?: (qr: string) => void
  verbose?: boolean
}): Promise<WhatsAppSocket> {
  const authDir = path.resolve(options.authDir)
  fs.mkdirSync(authDir, { recursive: true, mode: 0o700 })
  let { primary, backup } = credentialFiles(authDir)
  const fallback = parseAuthFile(primary) === undefined && (primary !== undefined || backup !== undefined)
  const expected = normalizeAccountJid(options.expectedAccountJid, jidNormalizedUser)
  if ((fallback || options.expectedAccountJid) && !expected) {
    throw new Error('Cannot verify the WhatsApp account for these credentials')
  }

  const logger = makeBaileysLogger(options.verbose ? 'info' : 'silent')
  // Baileys 7.3 reads a missing or torn primary from .bak without modifying it.
  // Validate the credentials it actually selected before starting any transport.
  const { state, saveCreds } = await useMultiFileAuthState(authDir)
  const assertUnchanged = () => {
    const latest = credentialFiles(authDir)
    if (!sameBytes(primary, latest.primary) || !sameBytes(backup, latest.backup)) {
      throw new Error('WhatsApp credentials changed on disk')
    }
  }
  assertUnchanged()
  const hasSyncKey = (name: string) => {
    if (!isWhatsAppAuthFile(name)) return false
    const key = parseAuthFile(readAuthFile(path.join(authDir, name)))
    return hasSyncKeyBytes(key?.keyData)
  }
  let account = normalizeAccountJid(state.creds.me?.id, jidNormalizedUser)
  if (expected && account && account !== expected) throw new WhatsAppAccountChangedError('WhatsApp account changed')
  if (expected && !matchesWhatsAppCredentials(state.creds, expected, jidNormalizedUser, hasSyncKey)) {
    throw new Error('WhatsApp credentials do not match the linked account or are incomplete')
  }
  const previous = parseAuthFile(backup)
  if (fallback) {
    if (!backup || !expected || !matchesWhatsAppCredentials(previous, expected, jidNormalizedUser, hasSyncKey)) {
      throw new Error('Cannot verify the WhatsApp credential backup')
    }
    restoreCredentials(authDir, primary, backup)
    primary = backup
  } else if (backup && !canRotateBackup(previous, state.creds)) {
    throw new Error('Cannot replace a WhatsApp backup with unknown or different ownership')
  }
  const setKeys = state.keys.set.bind(state.keys)
  state.keys.set = (...args) => adapterMigrationLifecycle.track(Promise.resolve(setKeys(...args)))
  const { version } = await fetchLatestBaileysVersion()
  assertUnchanged()
  const sock = makeWASocket({
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    version,
    logger,
    printQRInTerminal: false,
    browser: [...LEGACY_WHATSAPP_BROWSER],
    syncFullHistory: false,
    markOnlineOnConnect: false,
  })

  async function persistCredentials() {
    const current = normalizeAccountJid(state.creds.me?.id, jidNormalizedUser)
    if (account && current !== account) throw new Error('WhatsApp account changed before saving')
    account ??= current
    assertUnchanged()
    // Baileys stages first, then rotates the primary into .bak. Copying it
    // ourselves would destroy the previous backup even if staging failed.
    await saveCreds()
    const next = credentialFiles(authDir)
    primary = next.primary
    backup = next.backup
    fs.chmodSync(resolveCredsPath(authDir), 0o600)
    if (backup) fs.chmodSync(resolveCredsBackupPath(authDir), 0o600)
  }
  sock.ev.on('creds.update', () => enqueueSaveCreds(authDir, persistCredentials))
  if (options.onQr) {
    sock.ev.on('connection.update', (update) => {
      if (update.qr) options.onQr?.(update.qr)
    })
  }
  const ws = sock.ws as unknown as { on?: (event: string, handler: (err: Error) => void) => void }
  ws.on?.('error', (err) => {
    console.error('[WhatsApp] WebSocket error:', err.message)
  })

  return sock
}

async function endSocket(sock: WhatsAppSocket, reason: string): Promise<void> {
  if (sock.getStatus?.() !== 'closing') {
    await sock.end?.(new Error(reason))
    return
  }
  await new Promise<void>(resolve => {
    const onClose = (update: Partial<ConnectionState>) => {
      if (update.connection !== 'close') return
      sock.ev.off('connection.update', onClose)
      resolve()
    }
    sock.ev.on('connection.update', onClose)
  })
}

export async function closeWhatsAppSocket(sock: WhatsAppSocket, reason = 'closed'): Promise<void> {
  try {
    await adapterMigrationLifecycle.track(endSocket(sock, reason))
  } catch {
    // best-effort shutdown
  }
}

export async function waitForWhatsAppCredsSave(authDir: string): Promise<void> {
  await (credsSaveQueues.get(path.resolve(authDir)) ?? Promise.resolve())
}

function resolveCredsPath(authDir: string): string {
  return path.join(path.resolve(authDir), CREDS_FILE)
}

function resolveCredsBackupPath(authDir: string): string {
  return path.join(path.resolve(authDir), CREDS_BACKUP_FILE)
}

function readAuthFile(file: string): Buffer | undefined {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid WhatsApp authentication file')
  return fs.readFileSync(file)
}

function credentialFiles(authDir: string) {
  return {
    primary: readAuthFile(resolveCredsPath(authDir)),
    backup: readAuthFile(resolveCredsBackupPath(authDir)),
  }
}

function sameBytes(before: Buffer | undefined, after: Buffer | undefined): boolean {
  return before && after ? before.equals(after) : before === after
}

function parseAuthFile(bytes: Buffer | undefined) {
  if (!bytes) return
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  try {
    return JSON.parse(text, BufferJSON.reviver)
  } catch {
    return undefined
  }
}

function canRotateBackup(previous: AuthenticationCreds | undefined, current: AuthenticationCreds): boolean {
  if (!previous) return false
  if (previous.me) {
    const owner = normalizeAccountJid(previous.me.id, jidNormalizedUser)
    return !!owner && owner === normalizeAccountJid(current.me?.id, jidNormalizedUser)
  }
  // QR pairing can rotate the same device's pre-link state before it has a JID.
  // This permits ordinary rotation only. Such a file cannot recover a login.
  const identity = previous.signedIdentityKey?.public
  return previous.registered === false && previous.registrationId === current.registrationId &&
    identity instanceof Uint8Array && identity.length === 32 && current.signedIdentityKey?.public instanceof Uint8Array &&
    Buffer.from(identity).equals(current.signedIdentityKey.public)
}

function restoreCredentials(authDir: string, original: Buffer | undefined, backup: Buffer) {
  const destination = resolveCredsPath(authDir)
  const stage = `${destination}.${crypto.randomUUID()}.tmp`
  const fd = fs.openSync(stage, 'wx', 0o600)
  try {
    try {
      fs.writeFileSync(fd, backup)
    } finally {
      fs.closeSync(fd)
    }
    if (!readAuthFile(resolveCredsBackupPath(authDir))?.equals(backup)) throw new Error('WhatsApp backup changed during recovery')
    if (!original) {
      fs.linkSync(stage, destination)
      return
    }
    // Keep the torn bytes out of the managed account's file allowlist and
    // out of the SDK's next primary -> .bak rotation.
    const accounts = path.join(getEchoFlowConfigDir(), 'whatsapp-auth')
    const parent = path.dirname(authDir) === accounts ? accounts : authDir
    const retained = fs.mkdtempSync(path.join(parent, '.backup-'))
    fs.writeFileSync(path.join(retained, CREDS_FILE), original, { flag: 'wx', mode: 0o600 })
    if (!readAuthFile(destination)?.equals(original)) throw new Error('WhatsApp credentials changed during recovery')
    fs.renameSync(stage, destination)
  } finally {
    fs.rmSync(stage, { force: true })
  }
}

function enqueueSaveCreds(authDir: string, saveCreds: () => Promise<void>): void {
  const prev = credsSaveQueues.get(authDir) ?? Promise.resolve()
  const save = adapterMigrationLifecycle.track(prev.then(saveCreds))
  const next = save
    .catch((err) => {
      console.warn('[WhatsApp] Failed to save credentials:', err instanceof Error ? err.message : err)
    })
    .finally(() => {
      if (credsSaveQueues.get(authDir) === next) {
        credsSaveQueues.delete(authDir)
      }
    })
  credsSaveQueues.set(authDir, next)
}

function makeBaileysLogger(level: 'silent' | 'info'): any {
  const noop = () => {}
  const sink = level === 'silent'
    ? { trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop }
    : {
        trace: console.debug.bind(console),
        debug: console.debug.bind(console),
        info: console.info.bind(console),
        warn: console.warn.bind(console),
        error: console.error.bind(console),
        fatal: console.error.bind(console),
      }
  return {
    level,
    child: () => makeBaileysLogger(level),
    ...sink,
  }
}
