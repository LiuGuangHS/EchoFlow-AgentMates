import { addAbortListener } from 'node:events'
import type { captureOAuthRequest } from '../../utils/auth.js'

// A logical request can recreate its SDK client for a retry or a buffered
// fallback. Only its original adapter can advance the login after a refresh.
export type RequestAuthorization = {
  provider?: 'deepseek' | 'grok' | 'openai' | 'default' | 'routed'
  generation?: string | null
  // Carry the sender across stream restarts and buffered fallbacks without
  // exposing its bearer in serializable request options.
  previous?: () => { baseURL: string; oauth: ReturnType<typeof captureOAuthRequest> }
}

export function bindProvider(
  authorization: RequestAuthorization,
  provider: NonNullable<RequestAuthorization['provider']>,
) {
  if (authorization.provider && authorization.provider !== provider) {
    throw new Error('Provider authorization changed before retrying the request')
  }
  authorization.provider = provider
}

/** Each request can leave a shared refresh without cancelling its peers. */
export async function waitForGrant<T>(
  read: () => Promise<T>,
  signal?: AbortSignal | null,
): Promise<T> {
  if (!signal) return read()
  signal.throwIfAborted()
  const cancelled = Promise.withResolvers<never>()
  using listener = addAbortListener(signal, () => cancelled.reject(signal.reason))
  return await Promise.race([read(), cancelled.promise])
}
