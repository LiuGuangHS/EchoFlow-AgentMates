/** Packaged renderer ↔ Expo. Device credentials and server addresses stay in Expo. */
export const phonePages = ['hosts', 'settings', 'dashboard', 'phone'] as const
export type PhonePage = typeof phonePages[number]
export type PhoneSettingsTab = 'providers' | 'general'
export const PHONE_MESSAGE_LIMIT_BYTES = { lan: 8 * 1024 * 1024, remote: 1024 * 1024 } as const
// Only the string port needs base64. Expo sends the original WAV to the paired computer.
export const PHONE_VOICE_MAX_BYTES = 4 * 1024 * 1024
export type PhoneVoiceUpload = { providerId: string; language: string; wavBase64: string }
export type PhoneMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
export type WorkspaceRequest =
  | { type: 'hello' | 'ready' | 'failed' }
  | { type: 'draft'; composer: string | null; attachments?: string }
  | { type: 'files'; sessionId: string }
  | { type: 'file'; sessionId: string; path: string }
  | { type: 'navigate'; page: PhonePage }
  | { type: 'external'; url: string }
  | { type: 'backEnabled'; enabled: boolean }
  | { type: 'request'; id: number; path: string; method: PhoneMethod; body?: unknown; image?: boolean }
  | { type: 'cancel' | 'close'; id: number }
  | { type: 'connect'; id: number; sessionId: string }
  | { type: 'send'; id: number; data: string }

export type WorkspaceEvent =
  | { type: 'welcome'; name: string; projectRoot?: string; remote?: boolean; voice?: boolean; composer?: string; attachments?: string }
  | { type: 'back' }
  | { type: 'settings'; tab: PhoneSettingsTab }
  | { type: 'response'; id: number; status: number; body?: unknown }
  | { type: 'open' | 'closed'; id: number }
  | { type: 'message'; id: number; data: string }

const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The reader accepts a literal, already decoded path under the session workdir. */
export function isPhoneWorkspaceFile(sessionId: string, path: string): boolean {
  return typeof sessionId === 'string' && idPattern.test(sessionId) &&
    typeof path === 'string' && path.length <= 4096 && !path.startsWith('~') &&
    !/[\\:\x00-\x1f\x7f]/.test(path) &&
    path.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

const sessionReads = new Set([
  'messages', 'summary', 'chat/status', 'history-recovery', 'slash-commands', 'inspection', 'trajectory',
  'background-tasks', 'media-image', 'turn-checkpoints', 'turn-checkpoints/diff',
  'workspace/tree', 'workspace/file', 'workspace/status', 'workspace/diff',
  'workspace/download', 'workspace/stat', 'workspace/search',
])
const mobileReads = new Set([
  '/api/themes', '/api/settings/user', '/api/providers', '/api/providers/presets', '/api/models', '/api/models/current',
  '/api/providers/auth-status', '/api/sessions/live-status', '/api/sessions/project-history',
  '/api/effort', '/api/permissions/mode', '/api/sessions', '/api/sessions/mobile-status',
  '/api/sessions/prompt-history', '/api/sessions/recent-projects', '/api/skills/commands', '/api/skills/mentions',
  '/api/agents', '/api/workflows', '/api/scheduled-tasks', '/api/scheduled-tasks/runs',
])
const mobilePuts = new Set([
  '/api/models/current', '/api/effort', '/api/permissions/mode', '/api/settings/user', '/api/providers/reorder',
])

function isTeamPathSegment(value: string): boolean {
  try {
    const name = decodeURIComponent(value)
    return name !== '.' && name !== '..' && !/[/\\\0]/.test(name)
  } catch {
    return false
  }
}

/** Business API shared by the phone sidecar and the bundled renderer. */
export function isPhoneWorkspaceRoute(method: string, path: string): boolean {
  const session = /^\/api\/sessions\/([^/]+)(?:\/(.+))?$/.exec(path)
  if (session && idPattern.test(session[1]!)) {
    const part = session[2]
    if (!part) return ['GET', 'PATCH', 'DELETE'].includes(method)
    if (method === 'POST') return part === 'branch' || part === 'rewind' || part === 'optimize-draft'
    if (method === 'PATCH') return part === 'archive'
    if (method !== 'GET') return false
    return sessionReads.has(part) || /^tool-images\/[\w-]+\/\d+$/.test(part) ||
      /^background-tasks\/[\w-]{1,128}\/output$/.test(part) ||
      /^subagents\/by-(?:tool|agent)\/[\w-]{1,256}$/.test(part)
  }
  const plan = /^\/api\/teams\/([^/]+)\/plan(?:\/(approve|return|cancel|retry|end|pause|resume))?$/.exec(path)
  if (plan) return method === (plan[2] ? 'POST' : 'PATCH') && isTeamPathSegment(plan[1]!)
  if (method === 'POST') {
    return path === '/api/providers' || path === '/api/sessions' || path === '/api/sessions/prompt-history' ||
      path === '/api/sessions/optimize-draft' || path === '/api/search/sessions' || path === '/api/scheduled-tasks' ||
      /^\/api\/scheduled-tasks\/[a-f0-9]{8}\/run$/.test(path) ||
      /^\/api\/providers\/[\w~-]+\/activate$/.test(path) ||
      /^\/api\/themes\/(save|apply|delete)$/.test(path)
  }
  if (method === 'PUT' && mobilePuts.has(path)) return true
  if (method === 'PUT' || method === 'DELETE') {
    if (/^\/api\/scheduled-tasks\/[a-f0-9]{8}$/.test(path)) return true
    const provider = /^\/api\/providers\/([^/]+)$/.exec(path)
    if (provider) return idPattern.test(provider[1]!)
  }
  if (method !== 'GET') return false
  if (/^\/api\/scheduled-tasks\/(?:[a-f0-9]{8}\/runs|runs\/[a-f0-9]{24})$/.test(path)) return true
  const team = /^\/api\/teams\/session\/([^/]+)\/(?:plan|workbench)$/.exec(path)
  if (team) return idPattern.test(team[1]!)
  const member = /^\/api\/teams\/([^/]+)\/members\/([^/]+)\/transcript$/.exec(path)
  if (member) return isTeamPathSegment(member[1]!) && isTeamPathSegment(member[2]!)
  const activity = /^\/api\/(?:tasks\/lists|workflows\/session-runs)\/([^/]+)$/.exec(path)
  if (activity) return idPattern.test(activity[1]!)
  return mobileReads.has(path)
}

export function phoneProjectDirectory(root: string, name: string): string | null {
  const trimmed = name.trim()
  if (!trimmed) return root
  if (trimmed.startsWith('.') || /[\\/\0]/.test(trimmed) || trimmed.length > 64) return null
  return root + '/' + trimmed
}
