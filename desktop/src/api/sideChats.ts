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
    return signal ? api.post<SideChatSession>(path, body, { signal }) : api.post<SideChatSession>(path, body)
  },
  bindStudioCleanup() {
    const endpoint = getApiUrl('/api/sessions/theme-studio/side-chats/')
    const token = getAuthToken()
    return async (id: string) => {
      const response = await fetch(endpoint + encodeURIComponent(id), {
        method: 'DELETE', keepalive: true, redirect: 'error',
        headers: token ? { Authorization: 'Bearer ' + token } : {},
      })
      if (!response.ok && response.status !== 404) throw new Error('Could not close theme studio')
    }
  },
  discard(parentSessionId: string, sideChatId: string) {
    return api.delete(`/api/sessions/${encodeURIComponent(parentSessionId)}/side-chats/${encodeURIComponent(sideChatId)}`)
  },
}
