import type { SessionResource } from '../utils/teleport/api.js'
import * as discovery from './sessionDiscovery.js'

export type AssistantSession = Pick<SessionResource, 'id'>
export type DiscoverAssistantSessions = () => Promise<AssistantSession[]>

function resolveDiscovery(
  source: { discoverAssistantSessions: DiscoverAssistantSessions } | { __stubMissing: true },
): DiscoverAssistantSessions | null {
  if ('__stubMissing' in source || typeof source.discoverAssistantSessions !== 'function') return null
  return async () => {
    const sessions = await source.discoverAssistantSessions()
    if (!Array.isArray(sessions)) throw new Error('Invalid assistant session list.')
    // The single-session path reads index zero directly. Array.some skips holes.
    for (const session of sessions) {
      if (typeof session?.id !== 'string' || !session.id.trim()) {
        throw new Error('Invalid assistant session list.')
      }
    }
    return sessions
  }
}

export const discoverAssistantSessions = resolveDiscovery(discovery)
