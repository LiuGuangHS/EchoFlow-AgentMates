import { createHash, randomUUID } from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import type { GrokOAuthTokens } from './types.js'

export const GROK_OAUTH_FILE_ENV_KEY = 'GROK_OAUTH_FILE'

export function getGrokOAuthTokenFilePath(): string | null {
  return process.env[GROK_OAUTH_FILE_ENV_KEY]?.trim() || null
}

export type GrokOAuthGrant = {
  filePath: string
  generation: string
  tokens: GrokOAuthTokens
}

// A desktop login replaces the file, even when the same account signs in again.
// Include the bytes for writers that update an existing file in place.
function tokenGeneration(filePath: string, stat: fs.BigIntStats, raw: string): string {
  return createHash('sha256')
    .update([filePath, stat.dev, stat.ino, stat.mtimeNs, ''].join('\0'))
    .update(raw)
    .digest('hex')
}

function readTokenFile() {
  const configured = getGrokOAuthTokenFilePath()
  if (!configured) return null
  const filePath = path.resolve(configured)
  try {
    const fd = fs.openSync(filePath, 'r')
    try {
      const raw = fs.readFileSync(fd, 'utf8')
      const record: Record<string, unknown> = JSON.parse(raw)
      const tokens = normalizeTokenFile(record)
      if (!tokens) return null
      const generation = tokenGeneration(filePath, fs.fstatSync(fd, { bigint: true }), raw)
      return { grant: { filePath, tokens, generation }, record }
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
}

export function getGrokOAuthGrant(): GrokOAuthGrant | null {
  return readTokenFile()?.grant ?? null
}

export function getGrokOAuthTokens(): GrokOAuthTokens | null {
  return getGrokOAuthGrant()?.tokens ?? null
}

export async function getGrokOAuthTokensAsync(): Promise<GrokOAuthTokens | null> {
  const filePath = getGrokOAuthTokenFilePath()
  if (!filePath) return null
  try {
    return normalizeTokenFile(
      JSON.parse(await fs.promises.readFile(filePath, 'utf8')),
    )
  } catch {
    return null
  }
}

export function saveGrokOAuthTokens(tokens: GrokOAuthTokens): boolean {
  const filePath = getGrokOAuthTokenFilePath()
  if (!filePath) return false
  return writeTokenFile(path.resolve(filePath), tokens) !== null
}

export function saveRefreshedGrokOAuthTokens(
  expectedGeneration: string,
  tokens: GrokOAuthTokens,
): GrokOAuthGrant | null {
  const current = readTokenFile()
  if (current?.grant.generation !== expectedGeneration) return null
  if (!normalizeTokenFile(tokens)) throw new Error('Invalid Grok OAuth refresh response')

  // Keep unrecognized desktop fields, but never leave a stale credential alias.
  const { filePath } = current.grant
  const { record } = current
  for (const key of ['access_token', 'refresh_token', 'expires_at', 'id_token', 'client_id', 'token_type']) {
    delete record[key]
  }
  const generation = writeTokenFile(filePath, { ...record, ...tokens }, expectedGeneration)
  if (!generation && getGrokOAuthGrant()?.generation === expectedGeneration) {
    throw new Error('Failed to persist refreshed Grok OAuth tokens')
  }
  return generation ? { filePath, tokens, generation } : null
}

function writeTokenFile(
  filePath: string,
  tokens: GrokOAuthTokens,
  expectedGeneration?: string,
): string | null {
  const temporaryPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`
  let renamed = false
  try {
    if (!expectedGeneration) fs.mkdirSync(path.dirname(filePath), { recursive: true })
    const raw = `${JSON.stringify(tokens, null, 2)}\n`
    fs.writeFileSync(temporaryPath, raw, { mode: 0o600, flag: 'wx' })
    const generation = tokenGeneration(filePath, fs.statSync(temporaryPath, { bigint: true }), raw)
    if (expectedGeneration && getGrokOAuthGrant()?.generation !== expectedGeneration) return null
    fs.renameSync(temporaryPath, filePath)
    renamed = true
    return generation
  } catch {
    return null
  } finally {
    if (!renamed) {
      try {
        fs.rmSync(temporaryPath, { force: true })
      } catch {
        // Best-effort cleanup; never expose token contents in an error.
      }
    }
  }
}

function normalizeTokenFile(value: unknown): GrokOAuthTokens | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const accessToken = stringField(record, 'accessToken', 'access_token')
  const refreshToken = stringField(record, 'refreshToken', 'refresh_token')
  const expiresAt = expiryField(record.expiresAt ?? record.expires_at)
  if (!accessToken || !refreshToken || expiresAt === null) return null
  return {
    accessToken,
    refreshToken,
    expiresAt,
    ...optionalString(record, 'idToken', 'id_token'),
    ...optionalString(record, 'email'),
    ...optionalString(record, 'clientId', 'client_id'),
    ...optionalString(record, 'scope'),
    ...optionalString(record, 'tokenType', 'token_type'),
  }
}

function stringField(
  record: Record<string, unknown>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    if (typeof record[key] === 'string' && record[key].trim()) {
      return record[key].trim()
    }
  }
  return undefined
}

function optionalString(
  record: Record<string, unknown>,
  target: keyof GrokOAuthTokens,
  source: string = target,
): Partial<GrokOAuthTokens> {
  const value = stringField(record, target, source)
  return value ? { [target]: value } : {}
}

function expiryField(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value)
    if (Number.isFinite(numeric)) return numeric
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}
