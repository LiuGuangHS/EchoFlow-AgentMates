import { lstatSync, readFileSync } from 'node:fs'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { AuthenticationCreds, SignalDataTypeMap } from '@whiskeysockets/baileys'

const credsFile = 'creds.json'
const backupFile = `${credsFile}.bak`
// Match sender-key-memory before sender-key.
const keyCategories: readonly (keyof SignalDataTypeMap)[] = [
  'pre-key', 'session', 'sender-key-memory', 'sender-key', 'app-state-sync-key',
  'app-state-sync-version', 'lid-mapping', 'device-list', 'tctoken', 'identity-key', 'message-secret',
]

function parseKeyFile(name: string) {
  const primary = name.endsWith('.bak') ? name.slice(0, -'.bak'.length) : name
  if (name.length > 255 || !primary.endsWith('.json')) return
  const category = keyCategories.find(category => primary.startsWith(`${category}-`))
  if (!category) return
  const id = primary.slice(category.length + 1, -'.json'.length)
  if (category === 'identity-key' && !/^[A-Za-z0-9]+(?:_\d+)?\.\d+$/.test(id)) return
  const pattern = category === 'message-secret'
    ? /^(?:[A-Za-z0-9_.@+=-]|%[0-9a-fA-F]{2})+$/
    : /^[A-Za-z0-9_.@+=-]+$/
  if (id !== '__proto__' && pattern.test(id)) return { category, id, primary }
}

export function isWhatsAppAuthFile(name: string): boolean {
  return name === credsFile || name === backupFile || parseKeyFile(name) !== undefined
}

export function normalizeAccountJid(jid: unknown, jidNormalizedUser?: (jid: string) => string) {
  if (typeof jid !== 'string') return
  const match = /^([A-Za-z0-9]+)(?:_\d+)?(?::\d+)?@(s\.whatsapp\.net|c\.us|lid|hosted(?:\.lid)?)$/.exec(jid)
  if (!match) return
  if (jidNormalizedUser) return jidNormalizedUser(jid)
  // Launchers compare the user and domain without starting the SDK.
  return `${match[1]}@${match[2] === 'c.us' ? 's.whatsapp.net' : match[2]}`
}

/** Read-only discovery. Only the WhatsApp runtime validates keys and restores bytes. */
export function hasWhatsAppAuthCandidate(directory: string, expectedAccount: () => string | undefined): boolean {
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return false
  const primary = lstatSync(join(directory, credsFile), { throwIfNoEntry: false })
  if (primary) return primary.isFile() && primary.nlink === 1
  const file = join(directory, backupFile)
  const backup = lstatSync(file, { throwIfNoEntry: false })
  if (!backup?.isFile() || backup.nlink !== 1) return false
  const expected = normalizeAccountJid(expectedAccount())
  if (!expected) return false
  const bytes = readFileSync(file)
  try {
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes))
    return normalizeAccountJid(data?.me?.id) === expected
  } catch {
    return false
  }
}

// The caller supplies a stopped, bounded snapshot and verifies its ancestors and byte identities.
export async function validateWhatsAppAuthDirectory(
  directory: string,
  expectedAccountJid: string,
  { readOnly = false, allowPreLinkBackup = false } = {},
): Promise<void> {
  if (!await validateSnapshot(directory, expectedAccountJid, readOnly, allowPreLinkBackup).catch(() => false)) {
    throw new Error('WhatsApp authentication directory could not be validated')
  }
}

function hasKeyPair(pair: AuthenticationCreds['noiseKey'] | undefined): boolean {
  return pair?.public instanceof Uint8Array && pair.public.length === 32 &&
    pair.private instanceof Uint8Array && pair.private.length === 32
}

export function hasSyncKeyBytes(value: unknown): boolean {
  if (value instanceof Uint8Array) return value.length > 0
  return Array.isArray(value) && value.length > 0 &&
    value.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)
}

export function matchesWhatsAppCredentials(
  creds: AuthenticationCreds,
  expected: string,
  jidNormalizedUser: (jid: string) => string,
  hasSyncKey: (name: string) => boolean,
): boolean {
  if (normalizeAccountJid(creds?.me?.id, jidNormalizedUser) !== expected || !hasKeyPair(creds.noiseKey) ||
    !hasKeyPair(creds.signedIdentityKey) || !hasKeyPair(creds.signedPreKey?.keyPair) ||
    !(creds.signedPreKey.signature instanceof Uint8Array) || creds.signedPreKey.signature.length !== 64 ||
    !Number.isSafeInteger(creds.signedPreKey.keyId) || !Number.isSafeInteger(creds.registrationId) ||
    typeof creds.advSecretKey !== 'string' || Buffer.from(creds.advSecretKey, 'base64').length !== 32) return false
  const id = creds.myAppStateKeyId
  if (id === undefined) return true
  if (typeof id !== 'string' || !id) return false
  const encodedId = id.replaceAll('/', '__').replaceAll('\\', '__').replaceAll(':', '-')
  return hasSyncKey(`app-state-sync-key-${encodedId}.json`)
}

// QR pairing may rotate the same device's pre-link state before it has a JID.
// This backup can accompany a verified login, but cannot recover one.
export function matchesPreLinkBackup(previous: AuthenticationCreds | undefined, current: AuthenticationCreds): boolean {
  const identity = previous?.signedIdentityKey?.public
  return previous?.registered === false && !previous.me && previous.registrationId === current.registrationId &&
    identity instanceof Uint8Array && identity.length === 32 && current.signedIdentityKey?.public instanceof Uint8Array &&
    Buffer.from(identity).equals(current.signedIdentityKey.public)
}

async function validateSnapshot(
  path: string, expectedAccountJid: string, readOnly: boolean, allowPreLinkBackup: boolean,
): Promise<boolean> {
  const { BufferJSON, jidNormalizedUser, proto, useMultiFileAuthState } = await import('@whiskeysockets/baileys')

  const directory = resolve(path)
  const expected = normalizeAccountJid(expectedAccountJid, jidNormalizedUser)
  if (!expected || !(await lstat(directory)).isDirectory()) return false

  const files = new Set(await readdir(directory))
  if (!files.has(credsFile)) return false
  for (const name of files) {
    if (!isWhatsAppAuthFile(name)) return false
    const stat = await lstat(join(directory, name))
    if (!stat.isFile() || stat.nlink !== 1) return false
  }

  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const readJson = async (name: string) =>
    JSON.parse(decoder.decode(await readFile(join(directory, name))), BufferJSON.reviver)
  const matchesAccount = (creds: AuthenticationCreds) =>
    matchesWhatsAppCredentials(creds, expected, jidNormalizedUser, name => files.has(name))

  const primary = await readJson(credsFile)
  if (!matchesAccount(primary)) return false
  if (files.has(backupFile)) {
    const backup = await readJson(backupFile)
    if (!matchesAccount(backup) && !(allowPreLinkBackup && matchesPreLinkBackup(backup, primary))) return false
  }

  // Baileys can create a missing auth directory. Only use its disk reader on copies.
  const state = readOnly ? undefined : (await useMultiFileAuthState(directory)).state
  if (state && !matchesAccount(state.creds)) return false
  const validKey = (category: keyof SignalDataTypeMap, value: unknown) => {
    if (value == null) return false
    if (category === 'app-state-sync-key') {
      return typeof value === 'object' && hasSyncKeyBytes(proto.Message.AppStateSyncKeyData.fromObject(value).keyData)
    }
    if (category === 'identity-key') return value instanceof Uint8Array && (value.length === 32 || value.length === 33)
    if (category === 'message-secret') {
      return typeof value === 'object' && 'secret' in value && value.secret instanceof Uint8Array && value.secret.length === 32
    }
    return true
  }

  for (const name of files) {
    const key = parseKeyFile(name)
    if (!key) continue
    if (!files.has(key.primary) || !validKey(key.category, await readJson(name))) return false
    if (state && name === key.primary) {
      const records = await state.keys.get(key.category, [key.id])
      if (!validKey(key.category, records[key.id])) return false
    }
  }
  return true
}
