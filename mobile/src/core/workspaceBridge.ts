import { remoteComputerUseConsentPatch } from '../../../src/shared/computerUse'
import { projectMcpServers } from '../../../src/shared/mcpInspection'
import {
  PHONE_EXPORT_MAX_BYTES,
  PHONE_VOICE_MAX_BYTES,
  isPhoneWorkflowSave,
  isPhoneWorkspaceFile,
  isPhoneWorkspaceRoute,
  isPhoneWorkspaceSession,
  phoneMarkdownFilename,
  phonePages,
  phoneSettingsSections,
  type PhoneImageSource,
  type PhonePage,
  type PhoneSettingsSection,
  type PhoneVoiceUpload,
  type WorkspaceEvent,
  type WorkspaceRequest,
} from '../../../src/shared/phoneWorkspace'
import { projectPhoneTrajectory, type TrajectoryPage } from '../../../src/shared/trajectory'
import {
  handoffRoute, isHandoffSubmission, isHandoffTicket, isPhoneHandoffRoute,
  isPrepareHandoff, matchesTicket, type HandoffTicket,
} from '../../../src/shared/workspaceHandoff'
import { PRODUCT_SLUG } from '../config/productIdentity.generated'
import { base64ToBytes } from './base64'
import { browserKey, browserTabs, type BrowserTab } from './browserUse'
import { chatReducer, createChatState, parseServerEvent, type ChatState } from './chat'
import { ApiError, type ApiClient } from './client'
import { buildSocketOptions } from './connection'
import { validateEncodedMessageSize, type ComposerAttachment } from './chatComposer'
import { fetchWorkflowHistory } from './chatWorkflows'
import { phoneId } from './localRuntime'
import type { Drafts } from '../state/storage'
import type { SocketFactory, SocketLike } from './sessionTransport'
import { transcribeVoice, type VoiceLanguage } from './voiceApi'

export type WorkspaceBrowser = {
  sessionId: string
  syncEpoch: number
  ready: boolean
  tabs?: BrowserTab[]
  initialKey?: string
}

type WorkspaceSocket = {
  sessionId: string
  socket: SocketLike
  closing: boolean
  browser?: { sessionId: string; tabs?: BrowserTab[] }
  activity?: ChatState
}

type WorkspaceHost = {
  client: ApiClient
  credential: string
  drafts: Drafts
  projectRoot?: string
  canStartPhone?: boolean
  socketFactory: SocketFactory
  post(event: WorkspaceEvent): void
  navigate(page: PhonePage, section?: PhoneSettingsSection): void
  openExternal(url: string): void
  openFiles(sessionId: string): void
  openFile(sessionId: string, path: string): void
  pickImages?(source: PhoneImageSource, signal: AbortSignal): Promise<Pick<ComposerAttachment, 'name' | 'data'>[]>
  saveExport?(file: { name: string; mimeType: string; bytes: Uint8Array<ArrayBuffer> }, signal: AbortSignal): Promise<boolean>
  showBrowser?(view: WorkspaceBrowser | undefined): void
  onPhoneActivity?(): void
  onDispose?(): void
  canHandoff?(): boolean
  startup(ready: boolean): void
  setBackEnabled(enabled: boolean): void
}

type WorkspaceApiRequest = Extract<WorkspaceRequest, { type: 'request' }>
type PickerRequest = Extract<WorkspaceRequest, { type: 'pickImages' | 'saveExport' }>

const sessionIdPattern = /^[\w-]{1,64}$/
const permissionCardPath = '/api/computer-use/open-permission-card'
const browserSettingsPath = '/api/browser-use'
const recoverCreatePath = '/api/sessions/recover-create'
const workflowSavePath = '/api/workflows/save'
const workflowDetail = /^\/api\/workflows\/runs\/([^/]+)\/wf_[a-z0-9-]{6,}$/
const transcribePath = '/api/voice/transcribe'
const voiceLanguages: VoiceLanguage[] = ['auto', 'zh', 'en', 'ja', 'ko', 'yue']
const sessionInspection = /^\/api\/sessions\/[^/?]+\/inspection(?:\?|$)/
const sessionTrajectory = /^\/api\/sessions\/([^/?]+)\/trajectory(?:\?|$)/

function projectInspection(value: unknown) {
  if (!value || typeof value !== 'object' || !('status' in value)) return value
  const status = value.status
  if (!status || typeof status !== 'object' || !('mcpServers' in status)) return value
  const mcpServers = projectMcpServers(status.mcpServers, 'bridge')
  return { ...value, status: { ...status, mcpServers } }
}

function imageType(bytes: Uint8Array) {
  if (bytes.length > 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((byte, i) => bytes[i] === byte)) return 'png'
  if (bytes.length > 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'jpeg'
  const header = String.fromCharCode(...bytes.subarray(0, 12))
  if (bytes.length > 6 && /^GIF8[79]a/.test(header)) return 'gif'
  if (bytes.length > 12 && header.startsWith('RIFF') && header.endsWith('WEBP')) return 'webp'
}

function decodeExport({ name, data, sessionId }: Extract<PickerRequest, { type: 'saveExport' }>) {
  if (typeof name !== 'string' || typeof data !== 'string' || data.length > 4 * Math.ceil(PHONE_EXPORT_MAX_BYTES / 3) ||
      data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return
  const theme = /^[^/\\:*?"<>|\u0000-\u001f\u007f]{1,100}\.echoflow-skin\.zip$/.test(name)
  const suffix = name.startsWith(PRODUCT_SLUG) ? name.slice(PRODUCT_SLUG.length) : ''
  const image = /^-token-usage-\d{8}\.png$/.test(suffix) ? 'png' : /^-image-\d{1,16}\.(png|jpe?g|gif|webp)$/.exec(suffix)?.[1]
  if (sessionId !== undefined ? !name.endsWith('.md') || name.length > 255 : !theme && !image) return
  const bytes = base64ToBytes(data)
  if (bytes.length > PHONE_EXPORT_MAX_BYTES) return
  if (sessionId !== undefined) {
    try {
      const markdown = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
      if (phoneMarkdownFilename(markdown) === name) return { name, bytes, mimeType: 'text/markdown' }
    } catch {
      // Reject binary or malformed UTF-8 before opening the system picker.
    }
    return
  }
  if (theme) {
    if (bytes.length <= 4 || ![80, 75, 3, 4].every((byte, i) => bytes[i] === byte)) return
    return { name, bytes, mimeType: 'application/zip' }
  }
  const type = imageType(bytes)
  if (type && type === (image === 'jpg' ? 'jpeg' : image)) return { name, bytes, mimeType: 'image/' + type }
}

function uploadVoice(client: ApiClient, body: unknown, signal: AbortSignal) {
  const input = (body ?? {}) as Partial<PhoneVoiceUpload>
  const { providerId, wavBase64 } = input
  const language = voiceLanguages.find(value => value === input.language)
  // The shared base64 decoder tolerates non-alphabet characters. Reject them before decoding.
  if (!language || typeof providerId !== 'string' || !providerId.trim() || providerId.length > 80 ||
      typeof wavBase64 !== 'string' || wavBase64.length > 4 * Math.ceil(PHONE_VOICE_MAX_BYTES / 3) ||
      wavBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(wavBase64)) {
    throw new ApiError('Invalid voice upload', 400, 'voice/invalid-audio')
  }
  const wav = base64ToBytes(wavBase64)
  if (wav.byteLength <= 44 || wav.byteLength > PHONE_VOICE_MAX_BYTES)
    throw new ApiError('Invalid WAV length', 400, 'voice/invalid-audio')
  return transcribeVoice(client, wav, { providerId, language, signal })
}

function isBrowserSwitch(value: unknown): value is { enabled: boolean; revision: number } {
  if (!value || typeof value !== 'object') return false
  const { enabled, revision } = value as Record<string, unknown>
  return typeof enabled === 'boolean' && typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0
}

function browserSwitchUpdate(body: unknown) {
  if (!isBrowserSwitch(body)) return false
  const confirmed = 'confirmed' in body ? body.confirmed : undefined
  return (body.enabled ? confirmed === true : confirmed === undefined || confirmed === false) &&
    Object.keys(body).every(key => key === 'enabled' || key === 'revision' || key === 'confirmed')
}

function projectBrowserSwitch(value: unknown) {
  if (!isBrowserSwitch(value) || !('driver' in value) || (value.driver !== 'builtin' && value.driver !== 'system')) return
  const { enabled, driver, revision } = value
  return { enabled, driver, revision }
}

function lanWorkflowSave(body: unknown) {
  if (!body || typeof body !== 'object') return false
  const { script, scope, name, cwd } = body as Record<string, unknown>
  return (scope === 'project' || scope === 'user') && typeof script === 'string' && script.trim().length > 0 &&
    typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name) &&
    typeof cwd === 'string' && /^(?:\/|[a-zA-Z]:[\\/]|\\\\)/.test(cwd) && !cwd.includes('\0') &&
    Object.keys(body).length === 4
}

function repositoryBranchRequest(body: unknown) {
  if (!body || typeof body !== 'object') return false
  const { workDir, name, from } = body as Record<string, unknown>
  return typeof workDir === 'string' && workDir.trim().length > 0 &&
    typeof name === 'string' && name.trim().length > 0 &&
    (from === undefined || from === null || typeof from === 'string') &&
    Object.keys(body).every(key => key === 'workDir' || key === 'name' || key === 'from')
}

function reviewRead(url: URL, sessionId: string, diff: boolean) {
  if (!isPhoneWorkspaceSession(sessionId)) return false
  const query = url.searchParams
  const source = query.get('source')
  const allowed = ['source']
  if (source === 'branch') {
    const ref = query.get('baseRef')
    if (!ref || ref.startsWith('-') || ref.includes('..') || ref.includes('@{') ||
        /[\s\x00-\x1f\x7f~^:?*[\\]/.test(ref) || ref.split('/').some(part => !part || part.startsWith('.'))) return false
    allowed.push('baseRef')
  } else if (source === 'commit') {
    if (!/^[0-9a-f]{4,64}$/i.test(query.get('commit') ?? '')) return false
    allowed.push('commit')
  } else if (source !== 'unstaged' && source !== 'staged' && source !== 'uncommitted') return false
  if (diff) {
    if (!isPhoneWorkspaceFile(sessionId, query.get('path') ?? '')) return false
    if (query.has('oldPath') && !isPhoneWorkspaceFile(sessionId, query.get('oldPath')!)) return false
    allowed.push('path', 'oldPath')
  }
  return [...query.keys()].every(key => allowed.includes(key) && query.getAll(key).length === 1)
}

// Only the packaged renderer owns this channel. It supplies relative paths,
// never a host, a credential, redirect behavior, or a socket URL.
function allowedPath(client: ApiClient, paired: boolean, { method, path, body, image }: WorkspaceApiRequest) {
  if (typeof path !== 'string' || !path.startsWith('/api/') || /[\\#\s\0]/.test(path)) return false
  const url = new URL(path, client.host.url)
  if (url.pathname !== path.split('?')[0] || url.origin !== client.host.url) return false
  if (['token', 'localToken', 'h5Token', 'serverUrl'].some(key => url.searchParams.has(key))) return false
  if (url.pathname.startsWith('/api/sessions/') && url.pathname.endsWith('/discard-placeholder') &&
      (path !== url.pathname || body !== undefined || image)) return false
  if (sessionInspection.test(path) && image) return false
  const trajectory = sessionTrajectory.exec(path)
  if (trajectory) {
    if (image || method !== 'GET' || body !== undefined || !isPhoneWorkspaceSession(trajectory[1])) return false
    const query = url.searchParams
    return !url.search || ([...query.keys()].length === 1 && !!(query.get('cursor') || query.get('after'))?.trim())
  }
  if (/^\/api\/(?:skills|plugins)(?:\/detail)?$/.test(url.pathname) && (image || body !== undefined)) return false
  if (url.pathname.startsWith('/api/agents') && method !== 'GET') {
    // The phone sidecar requires both the project and the selected scope on every edit.
    if (path !== url.pathname || image || !body || typeof body !== 'object' ||
        !('scope' in body) || (body.scope !== 'user' && body.scope !== 'project') ||
        !('cwd' in body) || typeof body.cwd !== 'string' || !body.cwd.trim()) return false
  }
  if (url.pathname === recoverCreatePath) {
    if (method !== 'POST' || path !== recoverCreatePath || (image !== undefined && image !== false)) return false
    if (!body || typeof body !== 'object' || !('requestId' in body) ||
        typeof body.requestId !== 'string' || !body.requestId.trim()) return false
  }
  // Only public pairing checks a per-device browser grant and pins the driver on the computer.
  if (url.pathname === browserSettingsPath) {
    if (!paired || client.host.auth !== 'remote' || path !== browserSettingsPath || image) return false
    return method === 'GET' ? body === undefined : method === 'PUT' && browserSwitchUpdate(body)
  }
  if (url.pathname === workflowSavePath) {
    if (path !== workflowSavePath || image || method !== 'POST') return false
    if (client.host.id === phoneId) return isPhoneWorkflowSave(body)
    return paired && client.host.auth === 'lan' && lanWorkflowSave(body)
  }
  if (isPhoneWorkspaceRoute(method, url.pathname, client.host.id === phoneId)) return true
  if (!paired) return false
  if (path === '/api/sessions/repository-branch') return method === 'POST' && !image && repositoryBranchRequest(body)
  if (path === '/api/computer-use/authorized-apps' && method === 'PUT') return remoteComputerUseConsentPatch(body)
  if (method === 'POST') {
    if (path === permissionCardPath) return body === undefined
    if (path === transcribePath) return true
    if (url.pathname === '/api/providers/official') return true
    // Conditional cleanup is limited to sessions the workspace can already delete.
    const session = /^(\/api\/sessions\/[^/]+)\/discard-placeholder$/.exec(url.pathname)
    return !!session && isPhoneWorkspaceRoute('DELETE', session[1]!)
  }
  if (method !== 'GET') return false
  const run = workflowDetail.exec(path)
  if (run) return client.host.auth === 'lan' && !image && body === undefined && isPhoneWorkspaceSession(run[1])
  const review = /^\/api\/sessions\/([^/]+)\/review(?:\/(diff|revision))?$/.exec(url.pathname)
  if (review) return !image && body === undefined && reviewRead(url, review[1]!, review[2] === 'diff')
  if (path === '/api/desktop-ui/preferences/profile' || path === '/api/voice/catalog' ||
      path === '/api/computer-use/status' || path === '/api/computer-use/authorized-apps')
    return body === undefined
  if (url.pathname === '/api/scheduled-tasks/notification-capabilities') return !url.search
  const git = /^\/api\/sessions\/([^/]+)\/(git-info|workspace\/git)$/.exec(url.pathname)
  if (git && isPhoneWorkspaceSession(git[1])) {
    return !image && body === undefined && (!url.search || (git[2] === 'workspace/git' && /^\?pr=[a-f0-9]{64}$/.test(url.search)))
  }
  if (url.pathname === '/api/models/catalog')
    return url.searchParams.getAll('provider').length === 1 &&
      [...url.searchParams.keys()].every(key => key === 'provider' || key === 'refresh')
  if (url.pathname === '/api/sessions/repository-context') return true
  if (url.pathname === '/api/filesystem/browse')
    return [...url.searchParams.keys()].every(key => key === 'path')
  return /^\/api\/(tasks|teams|connectors|activity-stats(\/[\w-]+)?)$/.test(url.pathname)
}

const activityTypes = new Set([
  'session_state', 'status', 'content_start', 'message_complete', 'error',
  'permission_request', 'permission_resolved', 'permission_requests_snapshot',
])

function phoneActivityChanged(entry: WorkspaceSocket, data: string) {
  const previous = entry.activity
  if (!previous) return false
  // Skip stream deltas when the type comes first. Nested tool input may have its own type.
  const firstType = /^\s*\{\s*"type"\s*:\s*"(\w+)"/.exec(data)?.[1]
  if (firstType && !activityTypes.has(firstType)) return false
  const event = parseServerEvent(data)
  if (!event || !activityTypes.has(event.type) || ('sessionId' in event && event.sessionId !== previous.sessionId)) return false
  if (event.type === 'status' && typeof event.state !== 'string') return false
  if (event.type === 'session_state' && typeof event.turnState !== 'string') return false
  if (event.type === 'permission_resolved' && event.requestInstanceId) {
    const { requestId, requestInstanceId } = event
    if (!previous.permissions.some(item => item.requestId === requestId && item.requestInstanceId === requestInstanceId)) return false
  }
  let update = event
  if (event.type === 'permission_request') {
    // Keep the queue identity, never a second copy of tool inputs or attachments.
    const { requestId, requestInstanceId, toolName } = event
    const pending = previous.permissions.find(item => item.requestId === requestId)
    if (pending && (!requestInstanceId || requestInstanceId === pending.requestInstanceId)) return false
    update = { type: 'permission_request', requestId, requestInstanceId, toolName, input: undefined }
  }
  const next = chatReducer(previous, update)
  entry.activity = { ...previous, turnActive: next.turnActive, permissions: next.permissions }
  const before = previous.permissions[0]
  const after = next.permissions[0]
  return before?.requestId !== after?.requestId || before?.requestInstanceId !== after?.requestInstanceId ||
    (previous.turnActive && !next.turnActive)
}

export function createWorkspaceBridge(host: WorkspaceHost) {
  const { client, credential, drafts, socketFactory } = host
  const state = drafts.workspace.bind(client.host.id)
  // Retain the single-draft messages used by the original packaged renderer.
  const draftKey = client.host.id + ':workspace:new'
  const filesKey = draftKey + ':files'
  const paired = client.host.id !== phoneId && !client.host.page && !!credential
  const showBrowser = paired ? host.showBrowser : undefined
  const onPhoneActivity = client.host.id === phoneId ? host.onPhoneActivity : undefined
  const native = paired || client.host.id === phoneId
  const picker = native ? host.pickImages : undefined
  const saveExport = native ? host.saveExport : undefined
  // The sidebar may export a session without opening a socket. Require a full history read in this document.
  const exportableSessions = new Set<string>()
  const pending = new Map<number, AbortController>()
  const sockets = new Map<number, WorkspaceSocket>()
  const handoffSockets = new Map<string, WorkspaceSocket>()
  let handoffHost: string | undefined
  let handoff: { ticket: HandoffTicket; socket: WorkspaceSocket } | undefined
  let preparing = 0
  let browser: WorkspaceBrowser | undefined
  let picking = false
  let ready = false
  let active = true
  let started = false
  let connected = false
  let lastId = 0

  function dismissBrowser() {
    if (!browser) return
    browser = undefined
    showBrowser?.(undefined)
  }

  function openBrowser(message: Extract<WorkspaceRequest, { type: 'browser' }>) {
    if (!showBrowser || !ready || browser) return
    const { id, target } = message
    const entry = sockets.get(id)
    if (!entry?.browser || entry.closing || entry.socket.readyState !== 1) return
    if (Object.keys(message).some(key => key !== 'type' && key !== 'id' && key !== 'target')) return
    let initialKey: string | undefined
    if (target !== undefined) {
      if (!target || typeof target !== 'object' || Object.keys(target).length !== 2) return
      const tab = entry.browser.tabs?.find(item => item.runId === target.runId && item.tabId === target.tabId)
      if (!tab) return
      initialKey = browserKey(tab)
    }
    browser = { ...entry.browser, syncEpoch: id, ready: true, initialKey }
    showBrowser(browser)
  }

  function browserDisconnected(id: number) {
    if (browser?.syncEpoch !== id || !browser.ready) return
    browser = { ...browser, ready: false, tabs: undefined }
    showBrowser?.(browser)
  }

  function receiveBrowserActivity(entry: WorkspaceSocket, id: number, data: string) {
    // Avoid decoding ordinary chat traffic twice. Only trust a parsed event on the owning socket.
    if (!entry.browser || !data.includes('"browser_activity"') || !state.current()) return
    const snapshot = parseServerEvent(data)
    if (snapshot?.type !== 'browser_activity' || snapshot.sessionId !== entry.browser.sessionId) return
    entry.browser.tabs = browserTabs(snapshot.activities, snapshot.sessionId)
    if (browser?.sessionId === snapshot.sessionId) {
      browser = { ...browser, syncEpoch: id, ready: true, tabs: entry.browser.tabs }
      showBrowser?.(browser)
    }
  }

  function closed(id: number) {
    browserDisconnected(id)
    const entry = sockets.get(id)
    if (entry && handoffSockets.get(entry.sessionId) === entry) {
      handoffSockets.delete(entry.sessionId)
      if (handoff?.socket === entry) handoff = undefined
    }
    if (sockets.delete(id) && active) host.post({ type: 'closed', id })
  }

  function close(id: number) {
    const entry = sockets.get(id)
    if (!entry || entry.closing) return
    entry.closing = true
    browserDisconnected(id)
    try {
      entry.socket.close()
    } catch {
      // A failed close does not confirm that the session can be discarded.
    }
    // The direct tunnel closes synchronously without emitting onclose.
    if (entry.socket.readyState === 3) closed(id)
  }

  function connect(id: number, sessionId: string) {
    try {
      if (typeof sessionId !== 'string' || !sessionIdPattern.test(sessionId)) throw new Error('Invalid session')
      // Once a replacement starts, an older socket is never eligible again, even if the new one fails.
      handoffSockets.delete(sessionId)
      if (handoff?.ticket.sessionId === sessionId) handoff = undefined
      const options = buildSocketOptions(client.host, credential, sessionId, 'native')
      // The desktop renderer consumes inline tool images. The native composer requests refs.
      const endpoint = new URL(options.url)
      endpoint.searchParams.delete('media')
      const socket = socketFactory({ ...options, url: endpoint.toString() })
      const entry: WorkspaceSocket = { sessionId, socket, closing: false }
      if (showBrowser) {
        for (const [previousId, previous] of sockets) {
          if (previous.browser?.sessionId !== sessionId) continue
          previous.browser = undefined
          browserDisconnected(previousId)
        }
        entry.browser = { sessionId }
      } else if (onPhoneActivity) {
        // A reconnect can overlap the old socket. Transfer the observation, not the transport.
        for (const previous of sockets.values()) {
          if (previous.activity?.sessionId !== sessionId) continue
          entry.activity = previous.activity
          previous.activity = undefined
        }
        entry.activity ??= createChatState(sessionId)
      }
      sockets.set(id, entry)
      if (paired && host.canHandoff) handoffSockets.set(sessionId, entry)
      const current = () => !entry.closing && sockets.get(id) === entry
      socket.onopen = () => {
        if (current()) host.post({ type: 'open', id })
      }
      socket.onmessage = event => {
        if (!current() || typeof event.data !== 'string') return
        receiveBrowserActivity(entry, id, event.data)
        if (onPhoneActivity && socket.readyState === 1 && state.current() && phoneActivityChanged(entry, event.data)) {
          onPhoneActivity()
        }
        host.post({ type: 'message', id, data: event.data })
      }
      socket.onclose = () => closed(id)
      socket.onerror = () => close(id)
    } catch {
      host.post({ type: 'closed', id })
    }
  }

  function respond(event: Extract<WorkspaceEvent, { type: 'response' }>) {
    // A port can accept a message and then throw. Retire the request before delivery.
    if (!pending.delete(event.id) || !active || !state.current()) return
    host.post(event)
  }

  async function openPicker(message: PickerRequest) {
    const { id } = message
    const controller = new AbortController()
    pending.set(id, controller)
    const invalid = () => respond({ type: 'response', id, status: 400 })
    if (!ready) return invalid()
    if (picking) {
      if (message.type === 'saveExport') return respond({ type: 'response', id, status: 204 })
      return respond({ type: 'response', id, status: 200, body: [] })
    }
    const { signal } = controller
    picking = true
    try {
      if (message.type === 'saveExport') {
        if (!saveExport) return invalid()
        const { sessionId } = message
        if (sessionId !== undefined && (!isPhoneWorkspaceSession(sessionId) || !exportableSessions.has(sessionId))) return invalid()
        if (Object.keys(message).length !== (sessionId === undefined ? 4 : 5)) return invalid()
        const file = decodeExport(message)
        if (!file) return invalid()
        if (sessionId !== undefined) exportableSessions.delete(sessionId)
        const saved = await saveExport(file, signal)
        return respond({ type: 'response', id, status: saved ? 200 : 204 })
      }
      const { source } = message
      if (!picker || (source !== 'camera' && source !== 'photos')) return invalid()
      const selected = await picker(source, signal)
      if (signal.aborted) return
      // Keep the camera/library URI and any original metadata on the phone.
      const body = selected.map(({ name, data }) => {
        if (!name || !data) throw new Error('Invalid photo')
        return { name, data }
      })
      const response = { type: 'response', id, status: 200, body } as const
      try {
        validateEncodedMessageSize(JSON.stringify(response), client.host.auth)
      } catch {
        return respond({ type: 'response', id, status: 413 })
      }
      respond(response)
    } catch (error) {
      const denied = error instanceof Error && error.name === 'NotAllowedError'
      respond({ type: 'response', id, status: denied ? 403 : 500 })
    } finally {
      // Detach the native picker's combined route and request signal.
      controller.abort()
      picking = false
      pending.delete(id)
    }
  }

  async function requestHandoff({ id, path, body, image }: WorkspaceApiRequest, signal: AbortSignal) {
    const current = () => active && ready && !signal.aborted && state.current() && host.canHandoff?.()
    if (!paired || !current() || image !== undefined) throw new ApiError('Unavailable', 403)
    const connected = (socket: WorkspaceSocket) => !socket.closing && socket.socket.readyState === 1 &&
      handoffSockets.get(socket.sessionId) === socket
    if (path === handoffRoute + '/prepare') {
      if (!isPrepareHandoff(body)) throw new ApiError('Invalid target', 400)
      const socket = handoffSockets.get(body.sessionId)
      if (!socket || !connected(socket)) throw new ApiError('Disconnected', 409)
      preparing = id
      handoff = undefined
      const ticket = await client.request(path, { method: 'POST', body, signal })
      if (!isHandoffTicket(ticket)) throw new ApiError('Unsupported host', 404)
      if (!current() || preparing !== id || !connected(socket) || ticket.expiresAt <= Date.now() ||
          ticket.sessionId !== body.sessionId || !!ticket.snapshot !== body.review ||
          (handoffHost && handoffHost !== ticket.hostId)) {
        throw new ApiError('Stale handoff', 409)
      }
      handoffHost = ticket.hostId
      handoff = { ticket, socket }
      return ticket
    }
    if (!isHandoffSubmission(body) || !handoff || !matchesTicket(handoff.ticket, body) ||
        !connected(handoff.socket) || handoff.ticket.expiresAt <= Date.now()) throw new ApiError('Stale handoff', 409)
    const { socket } = handoff
    handoff = undefined
    const result = await client.request<{ sent?: unknown }>(path, { method: 'POST', body, signal })
    if (!current() || !connected(socket) || result?.sent !== true) throw new ApiError('Unconfirmed', 502)
    return { sent: true }
  }

  async function request(message: Extract<WorkspaceRequest, { type: 'request' | 'flushDrafts' }>) {
    const { id } = message
    const controller = new AbortController()
    const { signal } = controller
    pending.set(id, controller)
    const isHandoff = message.type === 'request' && isPhoneHandoffRoute(message.method, message.path)
    try {
      if (message.type === 'flushDrafts') {
        // Cancel the receipt only. A later editor may be waiting on the same storage write.
        const saved = await state.flushDrafts?.()
        return respond({ type: 'response', id, status: saved ? 204 : 507 })
      }
      if (isHandoff) {
        const result = await requestHandoff(message, signal)
        return respond({ type: 'response', id, status: 200, body: result })
      }
      const { path, method, body, image } = message
      if (!allowedPath(client, paired, message) || (image && method !== 'GET')) throw new ApiError('Unsupported route', 404)
      const workflow = method === 'GET' && /^\/api\/workflows\/session-runs\/([^/?]+)$/.exec(path)
      let value: unknown
      if (path === transcribePath) {
        value = await uploadVoice(client, body, signal)
      } else if (image) {
        const url = new URL(path, client.host.url)
        const variant = url.searchParams.get('variant') === 'full' ? 'full' : 'thumb'
        url.searchParams.delete('variant')
        value = await client.image(url.pathname + url.search, variant, { signal })
      } else if (sessionTrajectory.test(path)) {
        value = projectPhoneTrajectory(await client.request<TrajectoryPage>(path, { signal }))
      } else if (workflow && client.host.auth === 'remote') {
        // The public session projection omits update times on older hosts.
        const { runs } = await fetchWorkflowHistory(client, workflow[1]!, signal)
        value = { runs: runs.map(run => ({ ...run, updatedAt: run.updatedAt ?? run.startedAt })) }
      } else if (workflowDetail.test(path)) {
        // The save panel only needs the completed definition. Keep other agents' outputs on the computer.
        const { sessionId, runId, status, workflowName, script } = await client.request<Record<string, unknown>>(path, { signal })
        value = { sessionId, runId, status, workflowName, script }
      } else if (path === workflowSavePath) {
        const { ok, name } = await client.request<Record<string, unknown>>(path, { method, body, signal })
        value = { ok, name }
      } else {
        // The native permission dialog waits for the user on the computer.
        const timeoutMs = path === permissionCardPath ? 600_000 : undefined
        value = await client.request(path, { method, body, signal, timeoutMs })
        if (path === browserSettingsPath) value = projectBrowserSwitch(value)
        if (sessionInspection.test(path)) value = projectInspection(value)
      }
      if (signal.aborted || !state.current()) return
      if (saveExport && method === 'GET' && !image && value && typeof value === 'object' &&
          'messages' in value && Array.isArray(value.messages)) {
        const history = /^\/api\/sessions\/([^/]+)\/messages\?mode=full$/.exec(path)
        if (history) exportableSessions.add(history[1]!)
      }
      if (value === undefined) return respond({ type: 'response', id, status: 204 })
      respond({ type: 'response', id, status: 200, body: value })
    } catch (error) {
      if (message.type === 'flushDrafts') return respond({ type: 'response', id, status: 507 })
      if (isHandoff) {
        const status = error instanceof ApiError && error.status >= 400 ? error.status : 0
        return respond({ type: 'response', id, status })
      }
      if (!(error instanceof ApiError)) return respond({ type: 'response', id, status: 0 })
      // The native decoder can reject invalid JSON or an invalid image on a 2xx response.
      const status = error.status > 0 && error.status < 400 ? 502 : error.status
      const { path } = message
      if (path === browserSettingsPath || sessionInspection.test(path) || sessionTrajectory.test(path)) {
        return respond({ type: 'response', id, status })
      }
      const detail = credential ? error.message.replaceAll(credential, '[REDACTED]') : error.message
      const code = credential && error.code?.includes(credential) ? undefined : error.code
      const body = { message: detail, code, error: code }
      respond({ type: 'response', id, status, body })
    } finally {
      if (preparing === id) preparing = 0
      pending.delete(id)
    }
  }

  function welcome() {
    if (!active || !state.current()) return
    connected = true
    host.post({
      type: 'welcome',
      name: client.host.name,
      composer: drafts.get(draftKey),
      attachments: drafts.get(filesKey),
      projectRoot: client.host.id === phoneId ? host.projectRoot : undefined,
      ...(client.host.auth === 'remote' && { remote: true }),
      ...(paired && host.canStartPhone !== undefined && { canStartPhone: host.canStartPhone }),
      ...(paired && { voice: true }),
      ...(paired && host.canHandoff && { handoff: true }),
      ...(showBrowser && { browserViewer: true }),
      ...(picker && { photoPicker: true }),
      ...(saveExport && { fileExport: true, markdownExport: true }),
      ...(state.flushDrafts && { durableDrafts: true }),
      ...state.snapshot(),
    })
  }

  function receive(data: string) {
    if (!active || !state.current()) return
    let message: WorkspaceRequest
    try {
      message = JSON.parse(data)
    } catch {
      return
    }
    if (!message || typeof message !== 'object') return
    if (message.type === 'hello') {
      if (started) return
      started = true
      const loaded = state.load()
      if (!loaded) welcome()
      else void loaded.then(welcome).catch(() => {
        if (active && state.current()) host.startup(false)
      })
      return
    }
    if (!connected) return
    if ('id' in message && (!Number.isSafeInteger(message.id) || message.id <= 0)) return
    if (message.type === 'request' || message.type === 'connect' || message.type === 'flushDrafts' ||
        message.type === 'pickImages' || message.type === 'saveExport') {
      if (!(message.id > lastId)) return
      lastId = message.id
    }
    switch (message.type) {
      case 'preference':
      case 'sessionDraft':
      case 'sessionQueue':
        state.update(message)
        break
      case 'draft':
        if (message.origin !== undefined) {
          state.update(message)
          break
        }
        if (message.composer === null) {
          drafts.delete(draftKey)
          drafts.delete(filesKey)
        } else if (typeof message.composer === 'string') {
          drafts.set(draftKey, message.composer)
          if (typeof message.attachments === 'string') drafts.set(filesKey, message.attachments)
        }
        break
      case 'ready':
      case 'failed':
        ready = message.type === 'ready'
        host.startup(ready)
        if (!ready) dispose()
        break
      case 'backEnabled':
        host.setBackEnabled(message.enabled === true)
        break
      case 'navigate':
        if (!phonePages.includes(message.page)) break
        if (message.section !== undefined && (message.page !== 'settings' || !phoneSettingsSections.includes(message.section))) break
        host.navigate(message.page, message.section)
        break
      case 'external':
        if (typeof message.url === 'string') host.openExternal(message.url)
        break
      case 'files':
        if (typeof message.sessionId === 'string' && sessionIdPattern.test(message.sessionId))
          host.openFiles(message.sessionId)
        break
      case 'file':
        if (isPhoneWorkspaceFile(message.sessionId, message.path))
          host.openFile(message.sessionId, message.path)
        break
      case 'browser':
        openBrowser(message)
        break
      case 'pickImages':
      case 'saveExport':
        void openPicker(message)
        break
      case 'flushDrafts':
      case 'request':
        void request(message)
        break
      case 'cancel': {
        const controller = pending.get(message.id)
        if (!controller) return
        pending.delete(message.id)
        if (preparing === message.id) {
          preparing = 0
          handoff = undefined
        }
        controller.abort()
        break
      }
      case 'connect':
        connect(message.id, message.sessionId)
        break
      case 'close':
        close(message.id)
        break
      case 'send': {
        const entry = sockets.get(message.id)
        if (!entry || entry.closing) return
        try {
          if (entry.socket.readyState !== 1 || typeof message.data !== 'string') throw new Error('Disconnected')
          validateEncodedMessageSize(message.data, client.host.auth)
          entry.socket.send(message.data)
        } catch {
          close(message.id)
        }
      }
    }
  }

  function dispose() {
    if (!active) return
    active = false
    state.signal.removeEventListener('abort', dispose)
    dismissBrowser()
    for (const controller of pending.values()) controller.abort()
    for (const id of sockets.keys()) close(id)
    pending.clear()
    sockets.clear()
    handoffSockets.clear()
    handoff = undefined
    handoffHost = undefined
    preparing = 0
    exportableSessions.clear()
    host.onDispose?.()
  }

  // A new binding can supersede this document before React unmounts its native view.
  state.signal.addEventListener('abort', dispose, { once: true })
  return { receive, dismissBrowser, dispose }
}
