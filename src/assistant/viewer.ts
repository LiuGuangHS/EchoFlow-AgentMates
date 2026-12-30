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
    if (!Array.isArray(sessions) || sessions.some(session => typeof session?.id !== 'string' || !session.id.trim())) {
      throw new Error('Invalid assistant session list.')
    }
    return sessions
  }
}

export const discoverAssistantSessions = resolveDiscovery(discovery)
