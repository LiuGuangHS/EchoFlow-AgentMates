import * as fs from 'fs'
import { createHash } from 'node:crypto'
import { getEchoFlowInternalDir as getInternalStorageDir } from '../../utils/echoFlowConfigRoot.js'
import * as path from 'path'
import { isDeepStrictEqual } from 'node:util'
import memoize from 'lodash-es/memoize.js'
import { getSecureStorage } from '../../utils/secureStorage/index.js'
import { clearKeychainCache } from '../../utils/secureStorage/macOsKeychainHelpers.js'
import { errorMessage, isENOENT } from '../../utils/errors.js'
import { resolveManagedStoragePath } from '../../utils/managedStoragePath.js'
import { logError } from '../../utils/log.js'
import { normalizeTokenFile } from './tokenFile.js'
import type { OpenAIOAuthTokens } from './types.js'

const STORAGE_KEY = 'openaiCodexOauth'
export const OPENAI_CODEX_OAUTH_FILE_ENV_KEY = 'OPENAI_CODEX_OAUTH_FILE'

const SECURE_STORAGE_CACHE_KEY = 'secure-storage'
const FILE_CACHE_KEY_PREFIX = 'file:'
const FILE_BACKED_STORAGE_MARKER_FILE = 'openai-oauth-file-backed'
let secureStorageRevision = 0

function getDesktopTokenFilePath(): string | null {
  const filePath = process.env[OPENAI_CODEX_OAUTH_FILE_ENV_KEY]?.trim()
  return filePath ? resolveManagedStoragePath(filePath, OPENAI_CODEX_OAUTH_FILE_ENV_KEY) : null
}

function getFileBackedStorageMarkerPath(): string {
  return path.join(getInternalStorageDir(), FILE_BACKED_STORAGE_MARKER_FILE)
}

function markFileBackedStorageUsed(): void {
  try {
    fs.mkdirSync(getInternalStorageDir(), { recursive: true })
    fs.writeFileSync(getFileBackedStorageMarkerPath(), '1\n', { mode: 0o600 })
  } catch (error) {
    logError(error)
  }
}

function clearFileBackedStorageMarker(): void {
  try {
    fs.rmSync(getFileBackedStorageMarkerPath(), { force: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logError(error)
    }
  }
}

function isSecureStorageFallbackDisabled(): boolean {
  return fs.existsSync(getFileBackedStorageMarkerPath())
}

// Capture the authority before asynchronous reads, including a re-login
// that atomically replaces a file with the same credentials.
export function getOpenAIOAuthGeneration(snapshot?: OpenAIOAuthTokens): string | null {
  const filePath = getDesktopTokenFilePath()
  if (!filePath) {
    if (isSecureStorageFallbackDisabled()) return null
    // Bind pending requests and shared refreshes to the observed login, even
    // when another process wrote it. Keep raw credentials out of the map key.
    const tokens = normalizeTokenFile(snapshot ?? getOpenAIOAuthTokens())
    if (!tokens) return null
    const identity = createHash('sha256').update(JSON.stringify(tokens)).digest('hex')
    return `secure:${getInternalStorageDir()}:${secureStorageRevision}:${identity}`
  }
  try {
    const stat = fs.statSync(filePath, { bigint: true })
    return [filePath, stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs, stat.size].join('\0')
  } catch (error) {
    if (!isENOENT(error)) logError(error)
    return null
  }
}

export type OpenAIOAuthGrant = {
  generation: string
  tokens: OpenAIOAuthTokens
}

// A cached snapshot binds a request to a login, but cannot confirm that
// login after an await. File generations already come from a live stat.
export async function readCurrentOpenAIOAuthGeneration(): Promise<string | null> {
  if (getDesktopTokenFilePath()) return getOpenAIOAuthGeneration()
  if (isSecureStorageFallbackDisabled()) return null
  clearKeychainCache()
  const tokens = await getOpenAIOAuthTokensAsync()
  clearOpenAIOAuthTokenCache()
  return tokens ? getOpenAIOAuthGeneration(tokens) : null
}

function readDesktopTokenFileSync(filePath = getDesktopTokenFilePath()): OpenAIOAuthTokens | null {
  if (!filePath) return null

  try {
    return normalizeTokenFile(JSON.parse(fs.readFileSync(filePath, 'utf-8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logError(error)
    }
    return null
  }
}

async function readDesktopTokenFileAsync(
  filePath = getDesktopTokenFilePath(),
): Promise<OpenAIOAuthTokens | null> {
  if (!filePath) return null

  try {
    const raw = await fs.promises.readFile(filePath, 'utf-8')
    return normalizeTokenFile(JSON.parse(raw))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logError(error)
    }
    return null
  }
}

function writeDesktopTokenFileSync(
  filePath: string,
  tokens: OpenAIOAuthTokens,
  expected?: OpenAIOAuthGrant,
): boolean {
  if (expected) {
    const record: Record<string, unknown> = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (!isDeepStrictEqual(normalizeTokenFile(record), expected.tokens)) return false
    tokens = { ...record, ...tokens }
  } else {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
  }
  const tmpFile = `${filePath}.tmp.${process.pid}.${Date.now()}`
  let renamed = false

  try {
    fs.writeFileSync(tmpFile, JSON.stringify(tokens, null, 2) + '\n', {
      mode: 0o600,
    })
    const staged = expected && fs.statSync(tmpFile, { bigint: true })
    if (expected && getOpenAIOAuthGeneration() !== expected.generation) return false
    fs.renameSync(tmpFile, filePath)
    renamed = true
    if (!staged) return true
    // A new login can replace the published file with byte-identical tokens.
    const published = fs.statSync(filePath, { bigint: true })
    return staged.dev === published.dev && staged.ino === published.ino
  } finally {
    if (!renamed) {
      try {
        fs.rmSync(tmpFile, { force: true })
      } catch (cleanupError) {
        if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') {
          logError(cleanupError)
        }
      }
    }
  }
}

export function saveOpenAIOAuthTokens(tokens: OpenAIOAuthTokens, expected?: OpenAIOAuthGrant): {
  success: boolean
  warning?: string
  superseded?: boolean
} {
  try {
    if (expected && getOpenAIOAuthGeneration() !== expected.generation) {
      return { success: false, superseded: true }
    }
    const filePath = getDesktopTokenFilePath()
    if (filePath) {
      if (!writeDesktopTokenFileSync(filePath, tokens, expected)) {
        return { success: false, superseded: true }
      }
      markFileBackedStorageUsed()
      return { success: true }
    }

    const storage = getSecureStorage()
    // A different process can change the grant without advancing our revision.
    // Compare and merge against the same uncached record before publishing.
    if (expected) clearKeychainCache()
    const data = storage.read() ?? {}
    if (expected && !isDeepStrictEqual(data[STORAGE_KEY], expected.tokens)) {
      return { success: false, superseded: true }
    }
    const next = expected ? { ...data[STORAGE_KEY], ...tokens } : tokens
    const result = storage.update({ ...data, [STORAGE_KEY]: next })
    if (result.success) {
      secureStorageRevision++
      // update() primes Keychain with its input. Verify the visible record
      // on the subsequent read, including when a fallback write succeeded.
      if (expected) clearKeychainCache()
      clearFileBackedStorageMarker()
    }
    return result
  } catch (error) {
    logError(error)
    return {
      success: false,
      warning: `Failed to save OpenAI OAuth tokens: ${errorMessage(error)}`,
    }
  } finally {
    clearOpenAIOAuthTokenCache()
  }
}

const getOpenAIOAuthTokensCached = memoize(
  (cacheKey: string): OpenAIOAuthTokens | null => {
    if (cacheKey.startsWith(FILE_CACHE_KEY_PREFIX)) {
      return readDesktopTokenFileSync(
        cacheKey.slice(FILE_CACHE_KEY_PREFIX.length),
      )
    }

    if (isSecureStorageFallbackDisabled()) {
      return null
    }

    try {
      const storage = getSecureStorage()
      const data = storage.read()
      return data?.openaiCodexOauth ?? null
    } catch (error) {
      logError(error)
      return null
    }
  },
)

export function getOpenAIOAuthTokens(): OpenAIOAuthTokens | null {
  const filePath = getDesktopTokenFilePath()
  return getOpenAIOAuthTokensCached(
    filePath ? `${FILE_CACHE_KEY_PREFIX}${filePath}` : SECURE_STORAGE_CACHE_KEY,
  )
}

export async function getOpenAIOAuthTokensAsync(): Promise<OpenAIOAuthTokens | null> {
  const filePath = getDesktopTokenFilePath()
  if (filePath) {
    return readDesktopTokenFileAsync(filePath)
  }

  if (isSecureStorageFallbackDisabled()) {
    return null
  }

  try {
    const storage = getSecureStorage()
    const data = await storage.readAsync()
    return data?.openaiCodexOauth ?? null
  } catch (error) {
    logError(error)
    return null
  }
}

export function clearOpenAIOAuthTokenCache(): void {
  getOpenAIOAuthTokensCached.cache?.clear?.()
}

export function deleteOpenAIOAuthTokens(): boolean {
  try {
    const filePath = getDesktopTokenFilePath()
    if (filePath) {
      fs.rmSync(filePath, { force: true })
      markFileBackedStorageUsed()
      clearOpenAIOAuthTokenCache()
      return true
    }

    const storage = getSecureStorage()
    const data = { ...storage.read() }
    delete data[STORAGE_KEY]
    const result = storage.update(data)
    if (result.success) secureStorageRevision++
    clearOpenAIOAuthTokenCache()
    return result.success
  } catch (error) {
    logError(error)
    return false
  }
}
