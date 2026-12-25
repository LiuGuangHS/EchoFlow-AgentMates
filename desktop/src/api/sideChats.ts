import { api, getApiUrl, getAuthToken } from '@/api/client'
import type { PermissionMode } from '@/types/settings'

export type SideChatSession = {
  sessionId: string
  parentSessionId: string
  workDir: string
  title: string
  ephemeral: true
  engine?: 'antigravity'
  permissionMode?: PermissionMode
}
export const sideChatsApi = {
  create(parentSessionId: string, signal?: AbortSignal) {
    const path = `/api/sessions/${encodeURIComponent(parentSessionId)}/side-chats`
    const body = { sideChatId: crypto.randomUUID() }
    if (parentSessionId === 'theme-studio') {
      signal?.throwIfAborted()
      const cleanup = sideChatsApi.bindStudioCleanup()
      const release = () => { void cleanup('side-' + body.sideChatId).catch(() => {}) }
      signal?.addEventListener('abort', release, { once: true })
      return api.post<SideChatSession>(path, body, { signal }).catch(error => {
        if (!signal?.aborted && !error?.status) release()
        throw error
      }).finally(() => signal?.removeEventListener('abort', release))
    }
    return signal ? api.post<SideChatSession>(path, body, { signal }) : api.post<SideChatSession>(path, body)
  },
  bindStudioCleanup() {
    return sideChatsApi.bindCleanup('theme-studio')
  },
  bindCleanup(parentSessionId: string) {
    const endpoint = getApiUrl(`/api/sessions/${encodeURIComponent(parentSessionId)}/side-chats/`)
    const token = getAuthToken()
    return async (id: string) => {
      const response = await fetch(endpoint + encodeURIComponent(id), {
        method: 'DELETE', keepalive: true, redirect: 'error',
        headers: token ? { Authorization: 'Bearer ' + token } : {},
      })
      if (!response.ok && response.status !== 404) throw new Error('Could not close side chat')
    }
  },
  async exists(parentSessionId: string, sideChatId: string, signal: AbortSignal) {
    try {
      const result = await api.get<{ sessionId: string }>(`/api/sessions/${encodeURIComponent(parentSessionId)}/side-chats/${encodeURIComponent(sideChatId)}`, { signal })
      return result.sessionId === sideChatId
    } catch (error) {
      if ((error as { status?: number })?.status === 404) return false
      throw error
    }
  },
  async discard(parentSessionId: string, sideChatId: string) {
    try {
      return await api.delete(`/api/sessions/${encodeURIComponent(parentSessionId)}/side-chats/${encodeURIComponent(sideChatId)}`)
    } catch (error) {
      if ((error as { status?: number })?.status !== 404) throw error
    }
  },
}
