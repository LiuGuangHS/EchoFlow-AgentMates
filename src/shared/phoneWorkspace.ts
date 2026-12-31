import { AGENT_SLUG_PATTERN } from './agentName'

/** Packaged renderer ↔ Expo. Device credentials and server addresses stay in Expo. */
export const phonePages = ['hosts', 'settings', 'dashboard', 'activity', 'phone'] as const
export type PhonePage = typeof phonePages[number]
export type PhoneSettingsTab = 'providers' | 'general'
export const phoneSettingsSections = ['notifications', 'permissions', 'about'] as const
export type PhoneSettingsSection = typeof phoneSettingsSections[number]
export type PhoneSettingsControl = 'permission' | 'effort' | 'autoQuestion'
export type PhoneSearchMatch = { messageId: string; role: 'user' | 'assistant' }
export type PhoneWorkspaceTarget =
  | { type: 'session'; sessionId: string; title?: string; match?: PhoneSearchMatch }
  | { type: 'scheduled' }
  | { type: 'new'; workDir?: string }
export type PhoneDraft = { composer: string; attachments?: string }
export type PhoneImage = { name: string; data: string }
export type PhoneImageSource = 'camera' | 'photos'
export type PhonePreferences = Record<string, string>
export const PHONE_PROJECT_DISPLAY_NAMES_KEY = 'agentmates-sidebar-project-display-names'

// The WebView has a single origin. Mirror only desktop UI preferences and keep
// project/session references bound to the selected device. Credentials stay in Expo.
const appearanceKeys = new Set([
  'agentmates.persistence.schemaVersion', 'agentmates-locale', 'agentmates-theme-preferences',
  'agentmates-theme', 'agentmates-light-theme', 'agentmates-dark-theme', 'agentmates-follow-system-theme',
  'agentmates-chat-appearance', 'agentmates-tab-behavior', 'agentmates-voice-input-device',
  'echoflow-activity-display', 'echoflow-completion-sound', 'echoflow-sidebar-position', 'echoflow-file-link-action',
])
const deviceKeys = new Set([
  'agentmates-open-tabs', 'agentmates-active-settings-tab', 'agentmates-session-runtime', 'agentmates.workspace',
  'agentmates-sidebar-project-order', 'agentmates-sidebar-pinned-projects', 'agentmates-sidebar-hidden-projects',
  'agentmates-sidebar-collapsed-projects', 'agentmates-sidebar-project-organization', 'agentmates-sidebar-project-sort',
  PHONE_PROJECT_DISPLAY_NAMES_KEY,
])

export function phonePreferenceScope(key: string) {
  if (appearanceKeys.has(key)) return 'appearance'
  if (deviceKeys.has(key)) return 'device'
}
export const PHONE_MESSAGE_LIMIT_BYTES = { lan: 8 * 1024 * 1024, remote: 1024 * 1024 } as const
// Only the string port needs base64. Expo sends the original WAV to the paired computer.
export const PHONE_VOICE_MAX_BYTES = 4 * 1024 * 1024
// Decoded ZIPs, raster images and Markdown sent to the native document picker.
export const PHONE_EXPORT_MAX_BYTES = 9 * 1024 * 1024
export type PhoneVoiceUpload = { providerId: string; language: string; wavBase64: string }
export type PhoneMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
export type WorkspaceRequest =
  | { type: 'hello' | 'ready' | 'failed' }
  | { type: 'draft'; origin?: string; composer: string | null; attachments?: string }
  | {
    type: 'sessionDraft'; sessionId: string; composer: string | null; attachments?: string
    fromProject?: string; fromSession?: string; followup?: true
  }
  | { type: 'sessionQueue'; sessionId: string; value: string | null; settleFirst?: true }
  | { type: 'flushDrafts'; id: number }
  | { type: 'preference'; key: string; value: string | null }
  | { type: 'files'; sessionId: string }
  | { type: 'file'; sessionId: string; path: string }
  | { type: 'pickImages'; id: number; source: PhoneImageSource }
  | { type: 'saveExport'; id: number; name: string; data: string; sessionId?: string }
  // The existing socket id identifies the session. Expo owns the viewer and all controls.
  | { type: 'browser'; id: number; target?: { runId: string; tabId: string } }
  | { type: 'navigate'; page: PhonePage; section?: PhoneSettingsSection }
  | { type: 'external'; url: string }
  | { type: 'backEnabled'; enabled: boolean }
  | { type: 'request'; id: number; path: string; method: PhoneMethod; body?: unknown; image?: boolean }
  | { type: 'cancel' | 'close'; id: number }
  | { type: 'connect'; id: number; sessionId: string }
  | { type: 'send'; id: number; data: string }

export type PhoneSessionInvalidation = {
  type: 'sessionInvalidated'
  sessionId: string
  state: 'pending' | 'changed' | 'deleted'
}

export type WorkspaceEvent =
  | {
    type: 'welcome'; name: string; projectRoot?: string; remote?: boolean; canStartPhone?: boolean
    voice?: boolean; browserViewer?: boolean; photoPicker?: boolean; handoff?: boolean
    fileExport?: boolean; markdownExport?: boolean
    composer?: string; attachments?: string; drafts?: Record<string, PhoneDraft>; activeDraft?: string
    sessionDrafts?: Record<string, PhoneDraft>; followupDrafts?: Record<string, PhoneDraft>
    queues?: Record<string, string>; preferences?: PhonePreferences; durableDrafts?: boolean
  }
  | { type: 'back' }
  | { type: 'networkChanged' }
  | { type: 'visibility'; active: boolean }
  | { type: 'settings'; tab: PhoneSettingsTab; control?: PhoneSettingsControl }
  | { type: 'target'; target: PhoneWorkspaceTarget }
  | { type: 'workspaceImported'; sessionId: string; path: string }
  | PhoneSessionInvalidation
  | { type: 'response'; id: number; status: number; body?: unknown }
  | { type: 'open' | 'closed'; id: number }
  | { type: 'message'; id: number; data: string }

const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isPhoneWorkspaceSession(id: unknown): id is string {
  return typeof id === 'string' && idPattern.test(id)
}

export function isPhoneSessionInvalidation(value: unknown): value is PhoneSessionInvalidation {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 3) return false
  const { type, sessionId, state } = value as Partial<PhoneSessionInvalidation>
  return type === 'sessionInvalidated' && isPhoneWorkspaceSession(sessionId) &&
    (state === 'pending' || state === 'changed' || state === 'deleted')
}

/** Only the transcript address crosses the bridge. Excerpts and JSONL offsets stay in search. */
export function isPhoneSearchMatch(value: unknown): value is PhoneSearchMatch {
  if (!value || typeof value !== 'object') return false
  const { messageId, role } = value as Partial<PhoneSearchMatch>
  return typeof messageId === 'string' && idPattern.test(messageId) && (role === 'user' || role === 'assistant')
}

/** The picker accepts only the name derived from the transcript's first heading. */
export function phoneMarkdownFilename(markdown: string) {
  const end = markdown.indexOf('\n')
  if (!markdown.startsWith('# ') || end <= 2 || !markdown.endsWith('\n') || markdown.includes('\0')) return
  const title = markdown.slice(2, end).trim()
  if (!title || title.includes('\r')) return
  const name = title.replace(/^\.+|[<>:"/\\|?*\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]|%2f|%5c/gi, '-')
  // Leave space for .md and a collision suffix without splitting a UTF-8 character.
  const encoder = new TextEncoder()
  let size = 0
  let safe = ''
  for (const point of name) {
    size += encoder.encode(point).byteLength
    if (size > 244) break
    safe += point
  }
  safe = safe.replace(/[. ]+$/, '') || 'session'
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(safe)) safe = 'session-' + safe
  return safe + '.md'
}

export type PhoneWorkflowSave = {
  sessionId: string
  runId: string
  taskId: string
  scope: 'user' | 'project'
  name: string
}

/** A phone can select an attempt, never supply its script or filesystem paths. */
export function isPhoneWorkflowSave(body: unknown): body is PhoneWorkflowSave {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  const keys = Object.keys(body)
  if (keys.length !== 5 || !['sessionId', 'runId', 'taskId', 'scope', 'name'].every(key => keys.includes(key))) return false
  const { sessionId, runId, taskId, scope, name } = body as Record<string, unknown>
  return isPhoneWorkspaceSession(sessionId) &&
    typeof runId === 'string' && /^wf_[a-z0-9-]{6,128}$/.test(runId) &&
    typeof taskId === 'string' && /^[\w-]{1,128}$/.test(taskId) &&
    (scope === 'user' || scope === 'project') &&
    typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,251}$/.test(name)
}

/** The reader accepts a literal, already decoded path under the session workdir. */
export function isPhoneWorkspaceFile(sessionId: string, path: string): boolean {
  return isPhoneWorkspaceSession(sessionId) &&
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
  '/api/activity-stats', '/api/activity-stats/7d', '/api/activity-stats/30d', '/api/activity-stats/rolling',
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
export function isPhoneWorkspaceRoute(method: string, path: string, local = true): boolean {
  if (local) {
    if (method === 'GET' && ['/api/skills', '/api/skills/detail', '/api/plugins', '/api/plugins/detail'].includes(path)) return true
    if (method === 'POST' && (path === '/api/agents' || path === '/api/workflows/save')) return true
    if (method === 'PUT' && path.startsWith('/api/agents/')) return AGENT_SLUG_PATTERN.test(path.slice('/api/agents/'.length))
  }
  if (local && path.startsWith('/api/memory/')) {
    if (method === 'PUT') return path === '/api/memory/file'
    return method === 'GET' && ['/api/memory/projects', '/api/memory/files', '/api/memory/file'].includes(path)
  }
  const session = /^\/api\/sessions\/([^/]+)(?:\/(.+))?$/.exec(path)
  if (session && isPhoneWorkspaceSession(session[1])) {
    const part = session[2]
    if (!part) return ['GET', 'PATCH', 'DELETE'].includes(method)
    if (part === 'discard-placeholder') return local && method === 'POST'
    if (method === 'POST') return part === 'branch' || part === 'rewind' || part === 'optimize-draft'
    if (method === 'PATCH') return part === 'archive'
    if (method !== 'GET') return false
    return sessionReads.has(part) || /^tool-images\/[\w-]+\/\d+$/.test(part) ||
      /^background-tasks\/[\w-]{1,128}\/output$/.test(part) ||
      /^subagents\/by-(?:tool|agent)\/[\w-]{1,256}$/.test(part)
  }
  const plan = /^\/api\/teams\/([^/]+)\/plan(?:\/(approve|return|cancel|retry|end|pause|resume|recover))?$/.exec(path)
  if (plan) return method === (plan[2] ? 'POST' : 'PATCH') && isTeamPathSegment(plan[1]!)
  if (method === 'POST') {
    return path === '/api/providers' || path === '/api/sessions' || path === '/api/sessions/recover-create' ||
      path === '/api/sessions/prompt-history' || path === '/api/sessions/optimize-draft' ||
      path === '/api/search/sessions' || path === '/api/scheduled-tasks' ||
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
  if (/^\/api\/scheduled-tasks\/(?:[a-f0-9]{8}\/runs|runs\/(?:[a-f0-9]{12}){1,2})$/.test(path)) return true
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
