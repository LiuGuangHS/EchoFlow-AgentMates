import { lock, withLease } from '../../utils/lockfile.js'
import {
  isGrokTokenExpired,
  refreshGrokTokens,
  withRefreshedGrokAccessToken,
  type GrokTokenFetchOptions,
} from './client.js'
import {
  getGrokOAuthGrant,
  saveRefreshedGrokOAuthTokens,
  type GrokOAuthGrant,
} from './storage.js'
import type { GrokOAuthTokens } from './types.js'

const refreshing = new Map<string, Promise<GrokOAuthGrant | null>>()
let lastRotation: { from: string; to: string } | undefined

export async function ensureFreshGrokTokens(
  options: GrokTokenFetchOptions = {},
): Promise<GrokOAuthTokens | null> {
  return (await getFreshGrokGrant(options))?.tokens ?? null
}

export async function forceRefreshGrokTokens(
  options: GrokTokenFetchOptions = {},
): Promise<GrokOAuthTokens | null> {
  return (await getFreshGrokGrant({ ...options, force: true }))?.tokens ?? null
}

/** Bind a retry to the grant used by the rejected request. */
export async function getFreshGrokGrant({
  expectedGeneration,
  force,
  ...options
}: GrokTokenFetchOptions & {
  expectedGeneration?: string
  force?: boolean
} = {}): Promise<GrokOAuthGrant | null> {
  const grant = getGrokOAuthGrant()
  if (!grant) return null
  const { generation, tokens } = grant
  if (expectedGeneration !== undefined && expectedGeneration !== generation) {
    // A concurrent 401 may have already rotated this exact generation.
    if (lastRotation?.from !== expectedGeneration || lastRotation.to !== generation) return null
    return isGrokTokenExpired(tokens.expiresAt) ? null : grant
  }
  const pending = refreshing.get(generation)
  if (pending) return pending
  if (!force && !isGrokTokenExpired(tokens.expiresAt)) return grant

  const result = refreshGrant(grant, options).finally(() => refreshing.delete(generation))
  refreshing.set(generation, result)
  return result
}

async function refreshGrant(
  grant: GrokOAuthGrant,
  options: GrokTokenFetchOptions,
): Promise<GrokOAuthGrant | null> {
  const { generation, tokens } = grant
  // Separate CLI processes can share the desktop token file. A new login
  // must be able to refresh independently while the old request is pending.
  try {
    const saved = await withLease(onCompromised => lock(
      `${grant.filePath}.refresh.${generation}`,
      { realpath: false, onCompromised },
    ), async lease => {
      if (getGrokOAuthGrant()?.generation !== generation) return null
      const response = await refreshGrokTokens(tokens.refreshToken, {
        ...options,
        timeoutMs: options.timeoutMs ?? 30_000,
        clientId: tokens.clientId ?? options.clientId,
      })
      lease.assertHeld()
      const updated = saveRefreshedGrokOAuthTokens(generation, withRefreshedGrokAccessToken(tokens, response))
      if (updated) lastRotation = { from: generation, to: updated.generation }
      return updated
    })
    if (!saved || getGrokOAuthGrant()?.generation !== saved.generation) return null
    return saved
  } catch (error) {
    if (getGrokOAuthGrant()?.generation !== generation) return null
    if ((error as NodeJS.ErrnoException).code === 'ELOCKED') return null
    throw error
  }
}

export function clearFreshGrokTokenCache(): void {
  lastRotation = undefined
}
