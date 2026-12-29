import { remoteComputerUseConsentPatch } from '../../../src/shared/computerUse'
import {
  PHONE_VOICE_MAX_BYTES,
  isPhoneWorkspaceFile,
  isPhoneWorkspaceRoute,
  phonePages,
  type PhoneImageSource,
  type PhonePage,
  type PhoneVoiceUpload,
  type WorkspaceEvent,
  type WorkspaceRequest,
} from '../../../src/shared/phoneWorkspace'
import { base64ToBytes } from './base64'
import { browserKey, browserTabs, type BrowserTab } from './browserUse'
import { parseServerEvent } from './chat'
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
  socket: SocketLike
  closing: boolean
  browser?: { sessionId: string; tabs?: BrowserTab[] }
}

type WorkspaceHost = {
  client: ApiClient
  credential: string
  drafts: Drafts
  projectRoot?: string
  socketFactory: SocketFactory
  post(event: WorkspaceEvent): void
  navigate(page: PhonePage): void
  openExternal(url: string): void
  openFiles(sessionId: string): void
  openFile(sessionId: string, path: string): void
  pickImages?(source: PhoneImageSource, signal: AbortSignal): Promise<Pick<ComposerAttachment, 'name' | 'data'>[]>
  showBrowser?(view: WorkspaceBrowser | undefined): void
  startup(ready: boolean): void
  setBackEnabled(enabled: boolean): void
}

type WorkspaceApiRequest = Extract<WorkspaceRequest, { type: 'request' }>

const sessionIdPattern = /^[\w-]{1,64}$/
const permissionCardPath = '/api/computer-use/open-permission-card'
const browserSettingsPath = '/api/browser-use'
const transcribePath = '/api/voice/transcribe'
const voiceLanguages: VoiceLanguage[] = ['auto', 'zh', 'en', 'ja', 'ko', 'yue']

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

// Only the packaged renderer owns this channel. It supplies relative paths,
// never a host, a credential, redirect behavior, or a socket URL.
function allowedPath(client: ApiClient, paired: boolean, { method, path, body, image }: WorkspaceApiRequest) {
  if (typeof path !== 'string' || !path.startsWith('/api/') || /[\\#\s\0]/.test(path)) return false
  const url = new URL(path, client.host.url)
  if (url.pathname !== path.split('?')[0] || url.origin !== client.host.url) return false
  if (['token', 'localToken', 'h5Token', 'serverUrl'].some(key => url.searchParams.has(key))) return false
  // Only public pairing checks a per-device browser grant and pins the driver on the computer.
  if (url.pathname === browserSettingsPath) {
    if (!paired || client.host.auth !== 'remote' || path !== browserSettingsPath || image) return false
    return method === 'GET' ? body === undefined : method === 'PUT' && browserSwitchUpdate(body)
  }
  if (isPhoneWorkspaceRoute(method, url.pathname, client.host.id === phoneId)) return true
  if (!paired) return false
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
  if (path === '/api/desktop-ui/preferences/profile' || path === '/api/voice/catalog' ||
      path === '/api/computer-use/status' || path === '/api/computer-use/authorized-apps')
    return body === undefined
  if (url.pathname === '/api/scheduled-tasks/notification-capabilities') return !url.search
  const gitInfo = /^(\/api\/sessions\/[^/]+)\/git-info$/.exec(url.pathname)
  if (gitInfo) return !url.search && isPhoneWorkspaceRoute('GET', gitInfo[1] + '/summary')
  if (url.pathname === '/api/models/catalog')
    return url.searchParams.getAll('provider').length === 1 &&
      [...url.searchParams.keys()].every(key => key === 'provider' || key === 'refresh')
  if (url.pathname === '/api/sessions/repository-context') return true
  if (url.pathname === '/api/filesystem/browse')
    return [...url.searchParams.keys()].every(key => key === 'path')
  return /^\/api\/(tasks|teams|connectors|activity-stats(\/[\w-]+)?)$/.test(url.pathname)
}

export function createWorkspaceBridge(host: WorkspaceHost) {
  const { client, credential, drafts, socketFactory } = host
  const state = drafts.workspace.bind(client.host.id)
  // Retain the single-draft messages used by the original packaged renderer.
  const draftKey = client.host.id + ':workspace:new'
  const filesKey = draftKey + ':files'
  const paired = client.host.id !== phoneId && !client.host.page && !!credential
  const showBrowser = paired ? host.showBrowser : undefined
  const picker = paired || client.host.id === phoneId ? host.pickImages : undefined
  const pending = new Map<number, AbortController>()
  const sockets = new Map<number, WorkspaceSocket>()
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
      const options = buildSocketOptions(client.host, credential, sessionId, 'native')
      // The desktop renderer consumes inline tool images. The native composer requests refs.
      const endpoint = new URL(options.url)
      endpoint.searchParams.delete('media')
      const socket = socketFactory({ ...options, url: endpoint.toString() })
      const entry: WorkspaceSocket = { socket, closing: false }
      if (showBrowser) {
        for (const [previousId, previous] of sockets) {
          if (previous.browser?.sessionId !== sessionId) continue
          previous.browser = undefined
          browserDisconnected(previousId)
        }
        entry.browser = { sessionId }
      }
      sockets.set(id, entry)
      const current = () => !entry.closing && sockets.get(id) === entry
      socket.onopen = () => {
        if (current()) host.post({ type: 'open', id })
      }
      socket.onmessage = event => {
        if (!current() || typeof event.data !== 'string') return
        receiveBrowserActivity(entry, id, event.data)
        host.post({ type: 'message', id, data: event.data })
      }
      socket.onclose = () => closed(id)
      socket.onerror = () => close(id)
    } catch {
      host.post({ type: 'closed', id })
    }
  }

  async function pickImages({ id, source }: Extract<WorkspaceRequest, { type: 'pickImages' }>) {
    if (!ready || !picker || (source !== 'camera' && source !== 'photos')) {
      host.post({ type: 'response', id, status: 400 })
      return
    }
    if (picking) {
      host.post({ type: 'response', id, status: 200, body: [] })
      return
    }
    picking = true
    const controller = new AbortController()
    pending.set(id, controller)
    const current = () => ready && !controller.signal.aborted && state.current()
    try {
      const selected = await picker(source, controller.signal)
      if (!current()) return
      // Keep the camera/library URI and any original metadata on the phone.
      const body = selected.map(({ name, data }) => {
        if (!name || !data) throw new Error('Invalid photo')
        return { name, data }
      })
      const response = { type: 'response', id, status: 200, body } as const
      try {
        validateEncodedMessageSize(JSON.stringify(response), client.host.auth)
      } catch {
        host.post({ type: 'response', id, status: 413 })
        return
      }
      host.post(response)
    } catch (error) {
      if (!current()) return
      const denied = error instanceof Error && error.name === 'NotAllowedError'
      host.post({ type: 'response', id, status: denied ? 403 : 500 })
    } finally {
      picking = false
      pending.delete(id)
    }
  }

  async function request(message: WorkspaceApiRequest) {
    const { id, path, method, body, image } = message
    const controller = new AbortController()
    const { signal } = controller
    pending.set(id, controller)
    try {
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
      } else if (workflow && client.host.auth === 'remote') {
        // The public session projection omits update times on older hosts.
        const { runs } = await fetchWorkflowHistory(client, workflow[1]!, signal)
        value = { runs: runs.map(run => ({ ...run, updatedAt: run.updatedAt ?? run.startedAt })) }
      } else {
        // The native permission dialog waits for the user on the computer.
        const timeoutMs = path === permissionCardPath ? 600_000 : undefined
        value = await client.request(path, { method, body, signal, timeoutMs })
        if (path === browserSettingsPath) value = projectBrowserSwitch(value)
      }
      if (signal.aborted) return
      if (value === undefined) host.post({ type: 'response', id, status: 204 })
      else host.post({ type: 'response', id, status: 200, body: value })
    } catch (error) {
      if (signal.aborted) return
      if (!(error instanceof ApiError)) {
        host.post({ type: 'response', id, status: 0 })
        return
      }
      // The native decoder can reject invalid JSON or an invalid image on a 2xx response.
      const status = error.status > 0 && error.status < 400 ? 502 : error.status
      if (path === browserSettingsPath) {
        host.post({ type: 'response', id, status })
        return
      }
      const message = credential ? error.message.replaceAll(credential, '[REDACTED]') : error.message
      const code = credential && error.code?.includes(credential) ? undefined : error.code
      const body = { message, code, error: code }
      host.post({ type: 'response', id, status, body })
    } finally {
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
      ...(paired && { voice: true }),
      ...(showBrowser && { browserViewer: true }),
      ...(picker && { photoPicker: true }),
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
    if (message.type === 'request' || message.type === 'connect' || message.type === 'pickImages') {
      if (!(message.id > lastId)) return
      lastId = message.id
    }
    switch (message.type) {
      case 'preference':
      case 'sessionDraft':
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
        if (!ready) dismissBrowser()
        host.startup(ready)
        break
      case 'backEnabled':
        host.setBackEnabled(message.enabled === true)
        break
      case 'navigate':
        if (phonePages.includes(message.page)) host.navigate(message.page)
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
        void pickImages(message)
        break
      case 'request':
        void request(message)
        break
      case 'cancel':
        pending.get(message.id)?.abort()
        break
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

  return {
    receive,
    dismissBrowser,
    dispose() {
      active = false
      dismissBrowser()
      for (const controller of pending.values()) controller.abort()
      for (const id of sockets.keys()) close(id)
      pending.clear()
      sockets.clear()
    },
  }
}
