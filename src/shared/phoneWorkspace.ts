/** Packaged renderer ↔ Expo. Device credentials and server addresses stay in Expo. */
export type PhonePage = 'hosts' | 'dashboard' | 'settings' | 'phone'
export type PhoneMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
export type WorkspaceRequest =
  | { type: 'hello' | 'ready' | 'failed' }
  | { type: 'files'; sessionId: string }
  | { type: 'navigate'; page: PhonePage }
  | { type: 'backEnabled'; enabled: boolean }
  | { type: 'request'; id: number; path: string; method: PhoneMethod; body?: unknown; image?: boolean }
  | { type: 'cancel' | 'close'; id: number }
  | { type: 'connect'; id: number; sessionId: string }
  | { type: 'send'; id: number; data: string }

export type WorkspaceEvent =
  | { type: 'welcome'; name: string; projectRoot?: string }
  | { type: 'back' }
  | { type: 'response'; id: number; status: number; body?: unknown }
  | { type: 'open' | 'closed'; id: number }
  | { type: 'message'; id: number; data: string }

const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const sessionReads = new Set([
  'messages', 'summary', 'chat/status', 'history-recovery', 'slash-commands', 'inspection',
  'background-tasks', 'media-image', 'turn-checkpoints', 'turn-checkpoints/diff',
  'workspace/tree', 'workspace/file', 'workspace/status', 'workspace/download', 'workspace/stat', 'workspace/search',
])
const mobileReads = new Set([
  '/api/themes', '/api/settings/user', '/api/providers', '/api/providers/presets', '/api/models', '/api/models/current',
  '/api/providers/auth-status', '/api/sessions/live-status', '/api/sessions/project-history',
  '/api/effort', '/api/permissions/mode', '/api/sessions', '/api/sessions/mobile-status',
  '/api/sessions/prompt-history', '/api/sessions/recent-projects', '/api/skills/commands', '/api/skills/mentions',
])

export function isPhoneWorkspaceRoute(method: string, path: string): boolean {
  if (method === 'POST') {
    return path === '/api/providers' || path === '/api/sessions' || path === '/api/sessions/prompt-history' ||
      /^\/api\/providers\/[\w~-]+\/activate$/.test(path) ||
      /^\/api\/themes\/(save|apply|delete)$/.test(path)
  }
  if (method === 'PUT' && ['/api/models/current', '/api/effort', '/api/settings/user', '/api/providers/reorder'].includes(path))
    return true
  if (method === 'PUT' || method === 'DELETE') {
    const provider = /^\/api\/providers\/([^/]+)$/.exec(path)
    if (provider) return idPattern.test(provider[1]!)
  }
  const session = /^\/api\/sessions\/([^/]+)(?:\/(.+))?$/.exec(path)
  if (session && idPattern.test(session[1]!)) {
    const part = session[2]
    if (!part) return ['GET', 'PATCH', 'DELETE'].includes(method)
    if (method === 'PATCH') return part === 'archive'
    return method === 'GET' && (sessionReads.has(part) || /^tool-images\/[\w-]+\/\d+$/.test(part))
  }
  return method === 'GET' && mobileReads.has(path)
}

export function phoneProjectDirectory(root: string, name: string): string | null {
  const trimmed = name.trim()
  if (!trimmed) return root
  if (trimmed.startsWith('.') || /[\\/\0]/.test(trimmed) || trimmed.length > 64) return null
  return root + '/' + trimmed
}
