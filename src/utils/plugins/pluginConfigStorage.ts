import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { getClaudeConfigHomeDir, getInternalStorageDir } from '../envUtils.js'
import { getErrnoCode, isENOENT } from '../errors.js'
import { decodeJsonText, parseStoredJson, stringifyJsonUpdate } from '../jsonRead.js'
import { lockSync } from '../lockfile.js'
import { resolveManagedStoragePath } from '../managedStoragePath.js'
import { getSecureStorage } from '../secureStorage/index.js'
import { clearKeychainCache } from '../secureStorage/macOsKeychainHelpers.js'
import { macOsKeychainStorage } from '../secureStorage/macOsKeychainStorage.js'
import { plainTextStorage } from '../secureStorage/plainTextStorage.js'
import { getSettingsFilePathForSource, updateSettingsForSource } from '../settings/settings.js'
import { resetSettingsCache } from '../settings/settingsCache.js'
import type { UserConfigSchema, UserConfigValues } from './mcpbHandler.js'

type Fields = Record<string, unknown>
type Change = {
  values: UserConfigValues
  schema: UserConfigSchema
  serverName?: string
}
const prefix = 'echoflow:plugin-secret:'
const version = prefix + 'v1:'

export function pluginSecretSlot(pluginId: string, serverName?: string) {
  return serverName === undefined ? pluginId : pluginId + '/' + serverName
}

function fields(value: unknown): Fields {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid plugin configuration')
  }
  return value as Fields
}

function readCredentials(path: string) {
  try {
    if (!lstatSync(path).isFile()) throw new Error('Invalid plugin storage path')
    return readFileSync(path)
  } catch (error) {
    if (isENOENT(error)) return undefined
    throw error
  }
}

function replaceCredentials(path: string, previous: Buffer | undefined, content: Buffer) {
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temporary, content, { mode: 0o600, flag: 'wx', flush: true })
    if (!isDeepStrictEqual(readCredentials(path), previous)) throw new Error('Credentials changed')
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function privateDirectory() {
  return resolveManagedStoragePath(getInternalStorageDir(), 'Plugin storage')
}

function encryptionKey(create: boolean) {
  const path = join(privateDirectory(), 'plugin-secrets.key')
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.size !== 32 || (process.platform !== 'win32' && (stat.mode & 0o077))) {
      throw new Error('Invalid plugin key')
    }
    return readFileSync(path)
  } catch (error) {
    if (!create || !isENOENT(error)) throw error
    const key = randomBytes(32)
    writeFileSync(path, key, { mode: 0o600, flag: 'wx', flush: true })
    return key
  }
}

function decode(slot: string, stored: unknown): Record<string, string> {
  try {
    return Object.fromEntries(Object.entries(fields(stored)).map(([name, value]) => {
      if (typeof value !== 'string') throw new Error()
      if (!value.startsWith(prefix)) return [name, value]
      if (!value.startsWith(version)) throw new Error()
      const data = Buffer.from(value.slice(version.length), 'base64')
      if (data.length < 28 || version + data.toString('base64') !== value) throw new Error()
      const cipher = createDecipheriv('aes-256-gcm', encryptionKey(false), data.subarray(0, 12))
      cipher.setAAD(Buffer.from(JSON.stringify([slot, name])))
      cipher.setAuthTag(data.subarray(12, 28))
      return [name, Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString()]
    }))
  } catch {
    throw new Error('Cannot read protected plugin configuration')
  }
}

export function loadPluginSecrets(slot: string) {
  const stored = getSecureStorage().read()?.pluginSecrets?.[slot]
  return stored === undefined ? undefined : decode(slot, stored)
}

function encode(slot: string, values: Record<string, string>, secrets: Fields) {
  const hasProtectedValues = Object.values(secrets).some(entry =>
    Object.values(fields(entry)).some(value => typeof value === 'string' && value.startsWith(prefix)),
  )
  const key = encryptionKey(!hasProtectedValues)
  return Object.fromEntries(Object.entries(values).map(([name, value]) => {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, nonce)
    cipher.setAAD(Buffer.from(JSON.stringify([slot, name])))
    const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    return [name, version + Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64')]
  }))
}

function applyChange(pluginId: string, configs: Fields, secrets: Fields, change: Change) {
  const { serverName, values, schema } = change
  const plugin = fields(configs[pluginId])
  const servers = fields(plugin.mcpServers)
  const slot = pluginSecretSlot(pluginId, serverName)
  const current = serverName === undefined ? plugin.options : servers[serverName]
  const options = { ...fields(current), ...values }
  const sensitive = new Map(Object.entries(decode(slot, secrets[slot])))
  for (const [name, value] of Object.entries(options)) {
    const submitted = Object.hasOwn(values, name)
    const undeclaredSecret = sensitive.has(name) && !Object.hasOwn(schema, name)
    if (schema[name]?.sensitive || undeclaredSecret) {
      if (submitted || !sensitive.has(name)) sensitive.set(name, String(value))
      delete options[name]
    } else if (submitted) {
      sensitive.delete(name)
    }
  }
  if (sensitive.size) {
    secrets[slot] = encode(slot, Object.fromEntries(sensitive), secrets)
  } else {
    delete secrets[slot]
  }
  if (current !== undefined || Object.keys(options).length) {
    configs[pluginId] = serverName === undefined
      ? { ...plugin, options }
      : { ...plugin, mcpServers: { ...servers, [serverName]: options } }
  }
}

function acquireLock() {
  const directory = privateDirectory()
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const deadline = Date.now() + 3000
  const wait = new Int32Array(new SharedArrayBuffer(4))
  for (;;) {
    try {
      return lockSync(join(directory, 'plugin-config'), { realpath: false, stale: 30000 })
    } catch (error) {
      if (getErrnoCode(error) !== 'ELOCKED' || Date.now() >= deadline) throw error
      Atomics.wait(wait, 0, 0, 20)
    }
  }
}

function applyPluginConfig(pluginId: string, configs: Fields, change?: Change) {
  const credentialsPath = join(getClaudeConfigHomeDir(), '.credentials.json')
  let storage = getSecureStorage()
  if (process.platform === 'darwin' && storage.name === 'keychain-with-plaintext-fallback') {
    clearKeychainCache()
    if (macOsKeychainStorage.read()) storage = macOsKeychainStorage
    else if (readCredentials(credentialsPath) !== undefined) storage = plainTextStorage
  }
  const original = storage === plainTextStorage ? readCredentials(credentialsPath) : undefined
  const previous = storage === plainTextStorage
    ? fields(original === undefined ? undefined : parseStoredJson(decodeJsonText(original)))
    : fields(storage.read() ?? undefined)
  const secrets = { ...fields(previous.pluginSecrets) }
  if (change) {
    applyChange(pluginId, configs, secrets, change)
  } else {
    delete configs[pluginId]
    for (const slot of Object.keys(secrets)) {
      if (slot === pluginId || slot.startsWith(pluginId + '/')) delete secrets[slot]
    }
  }

  if (isDeepStrictEqual(secrets, previous.pluginSecrets ?? {})) return
  const next = { ...previous }
  if (Object.keys(secrets).length) next.pluginSecrets = secrets
  else delete next.pluginSecrets

  // Roll back only the credential snapshot published by this operation.
  if (storage === plainTextStorage) {
    const published = Buffer.from(stringifyJsonUpdate(next, original))
    replaceCredentials(credentialsPath, original, published)
    return () => {
      if (original) replaceCredentials(credentialsPath, published, original)
      else {
        if (!readCredentials(credentialsPath)?.equals(published)) throw new Error('Credentials changed')
        rmSync(credentialsPath)
      }
    }
  }
  if (!storage.update(next).success) throw new Error('Plugin secret write failed')
  return () => {
    if (process.platform === 'darwin') clearKeychainCache()
    if (!isDeepStrictEqual(storage.read(), next)) throw new Error('Credentials changed')
    if (!storage.update(previous).success) throw new Error('Plugin secret rollback failed')
  }
}

class PluginRollbackError extends Error {}

// Notification or unlock failures can arrive after the settings rename.
// Check the edited plugin on disk before undoing its matching credentials.
function pluginConfigPublished(pluginId: string, expected: Fields): boolean {
  try {
    const file = getSettingsFilePathForSource('userSettings')!
    const current = fields(parseStoredJson(decodeJsonText(readFileSync(file))))
    return isDeepStrictEqual(fields(current.pluginConfigs)[pluginId], expected[pluginId])
  } catch {
    return false
  }
}

function persist(pluginId: string, change?: Change) {
  let rollback: (() => void) | undefined
  let expected: Fields | undefined
  const { error } = updateSettingsForSource('userSettings', settings => {
    const current = fields(settings.pluginConfigs)
    const configs = { ...current }
    try {
      rollback = applyPluginConfig(pluginId, configs, change)
    } catch {
      // The shared writer logs errors. Keep secure backend details private.
      throw new Error('Failed to update plugin configuration')
    }
    if (isDeepStrictEqual(configs, current)) return false
    expected = configs
    settings.pluginConfigs = configs
    return true
  })
  if (!error) return
  resetSettingsCache()
  if (expected && pluginConfigPublished(pluginId, expected)) return
  try {
    rollback?.()
  } catch {
    throw new PluginRollbackError('Could not restore previous plugin credentials')
  }
  throw error
}

export function updatePluginConfig(pluginId: string, change?: Change) {
  try {
    const release = acquireLock()
    try {
      persist(pluginId, change)
    } finally {
      release()
    }
  } catch (error) {
    if (error instanceof PluginRollbackError) throw error
    throw new Error('Failed to update plugin configuration')
  }
}
