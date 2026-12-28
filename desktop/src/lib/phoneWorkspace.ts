import type { PhoneMethod, PhonePage, WorkspaceEvent, WorkspaceRequest } from '../../../src/shared/phoneWorkspace'
import type { ComposerDraftState } from '../stores/chatStore'
import type { SettingsTab } from '../stores/uiStore'

type NativePort = { postMessage(data: string): void }
type Request = Extract<WorkspaceRequest, { type: 'request' }>
type HostResponse = Extract<WorkspaceEvent, { type: 'response' }>
type NewDraft = ComposerDraftState & { workDir: string; team: boolean }
export type SessionSocket = {
  readonly readyState: number
  send(data: string): void
  close(): void
  onopen: ((event: Event) => void) | null
  onclose: ((event: CloseEvent) => void) | null
  onerror: ((event: Event) => void) | null
  onmessage: ((event: MessageEvent) => void) | null
}

let workspace: PhoneWorkspace | null = null

export function isPhoneWorkspaceMode() {
  return import.meta.env?.MODE === 'phone-workspace'
}

export function getPhoneWorkspace() {
  return workspace
}

/** The settings rail, search results and slash commands share the same host capabilities. */
export function canOpenPhoneSettingsTab(tab: SettingsTab, host: Pick<PhoneWorkspace, 'projectRoot'>): boolean {
  return tab === 'general' || tab === 'providers' ||
    (!host.projectRoot && (tab === 'activity' || tab === 'computerUse'))
}

// A missing or retired native port must never select the browser network stack.
export function getPhoneTransport() {
  if (!isPhoneWorkspaceMode()) return null
  if (!workspace?.connected) throw new Error('Android workspace unavailable')
  return workspace
}

/** Runs only in the renderer built for the bundled Android view. */
export async function initializePhoneWorkspace() {
  if (!isPhoneWorkspaceMode()) return
  const port = (window as Window & { AgentMates?: NativePort }).AgentMates
  if (typeof port?.postMessage !== 'function') throw new Error('Missing Android workspace host')
  workspace ??= new PhoneWorkspace(port)
  await workspace.start()
}

/** A view has exactly one native host. Switching devices destroys the entire view. */
export class PhoneWorkspace {
  name = ''
  remote = false
  voice = false
  projectRoot?: string
  newDraft?: NewDraft
  connected = false
  private handshake?: Promise<void>
  private disposed = false
  private sequence = 0
  private menuHandler?: (target: string) => void
  private readonly pending = new Map<number, (event: HostResponse) => void>()
  private readonly sockets = new Map<number, PhoneSocket>()

  constructor(private readonly port: NativePort) {}

  private post(message: WorkspaceRequest) {
    if (!this.disposed) this.port.postMessage(JSON.stringify(message))
  }

  private cancel(id: number) {
    const resolve = this.pending.get(id)
    if (!resolve) return
    this.pending.delete(id)
    resolve({ type: 'response', id, status: 0 })
    this.post({ type: 'cancel', id })
  }

  start() {
    return this.handshake ??= new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout)
        window.removeEventListener('message', receive)
        window.removeEventListener('pagehide', onPageHide)
      }
      const timeout = window.setTimeout(() => {
        cleanup()
        reject(new Error('Android workspace did not respond'))
      }, 10000)
      const receive = (message: MessageEvent) => {
        if (message.source || typeof message.data !== 'string') return
        let event: WorkspaceEvent
        try {
          event = JSON.parse(message.data)
        } catch {
          return
        }
        if (!event || typeof event !== 'object') return
        if (event.type === 'welcome') {
          if (this.connected || typeof event.name !== 'string') return
          if (event.projectRoot !== undefined && typeof event.projectRoot !== 'string') return
          if (event.remote !== undefined && typeof event.remote !== 'boolean') return
          // Publish the host only after both parts of a restored draft are usable.
          if (event.composer !== undefined) {
            try {
              const composer = JSON.parse(event.composer)
              const attachments = event.attachments === undefined ? [] : JSON.parse(event.attachments)
              if (typeof composer?.input !== 'string' || !Array.isArray(attachments)) {
                throw new Error('Invalid draft contents')
              }
              this.newDraft = { ...composer, attachments }
            } catch {
              cleanup()
              reject(new Error('Invalid Android workspace draft'))
              return
            }
          }
          clearTimeout(timeout)
          this.name = event.name
          this.remote = event.remote === true
          this.voice = event.voice === true && event.projectRoot === undefined
          this.projectRoot = this.remote ? undefined : event.projectRoot
          this.connected = true
          resolve()
          return
        }
        if (!this.connected) return
        if (event.type === 'back') {
          window.history.back()
          return
        }
        if (event.type === 'settings') {
          if (event.tab === 'providers') this.menuHandler?.('providers')
          if (event.tab === 'general') this.menuHandler?.('settings')
          return
        }
        const { id } = event
        if (!Number.isSafeInteger(id) || id <= 0 || id > this.sequence) return
        if (event.type === 'response') {
          const { status } = event
          if (status !== 0 && (!Number.isInteger(status) || status < 200 || status > 599)) return
          this.pending.get(id)?.(event)
          this.pending.delete(id)
          return
        }
        if (event.type === 'open' || event.type === 'closed' ||
            (event.type === 'message' && typeof event.data === 'string')) {
          const socket = this.sockets.get(id)
          if (event.type === 'closed') this.sockets.delete(id)
          socket?.receive(event)
        }
      }
      const onPageHide = () => {
        cleanup()
        if (!this.connected) reject(new Error('Android workspace closed'))
        this.connected = false
        for (const id of this.pending.keys()) this.cancel(id)
        for (const socket of this.sockets.values()) socket.close()
        this.sockets.clear()
        this.disposed = true
      }
      window.addEventListener('message', receive)
      window.addEventListener('pagehide', onPageHide, { once: true })
      this.post({ type: 'hello' })
    })
  }

  startup(type: 'ready' | 'failed') {
    this.post({ type })
  }

  onNativeMenuNavigate(handler: (target: string) => void) {
    this.menuHandler = handler
    return () => {
      if (this.menuHandler === handler) this.menuHandler = undefined
    }
  }

  saveNewDraft(draft?: NewDraft) {
    const previous = this.newDraft
    if (draft === previous) return
    this.newDraft = draft
    if (!draft) {
      this.post({ type: 'draft', composer: null })
      return
    }
    // Only transfer file data when the attachment list changes, never on every keystroke.
    const { attachments, ...composer } = draft
    this.post({
      type: 'draft', composer: JSON.stringify(composer),
      attachments: previous?.attachments === attachments ? undefined : JSON.stringify(attachments),
    })
  }

  openFiles(sessionId: string) {
    this.post({ type: 'files', sessionId })
  }

  openFile(sessionId: string, path: string) {
    if (this.connected) this.post({ type: 'file', sessionId, path })
  }

  navigate(page: PhonePage) {
    this.post({ type: 'navigate', page })
  }

  openExternal(url: string) {
    this.post({ type: 'external', url })
  }

  setBackEnabled(enabled: boolean) {
    this.post({ type: 'backEnabled', enabled })
  }

  async request(method: PhoneMethod, path: string, signal: AbortSignal, body?: unknown, image?: boolean) {
    if (!this.connected) throw new Error('Android workspace unavailable')
    const id = ++this.sequence
    const request: Request = { type: 'request', id, path, method, body, image }
    if (signal.aborted) throw new DOMException('Request aborted', 'AbortError')
    const cancel = () => this.cancel(id)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const result = await new Promise<HostResponse>(resolve => {
        this.pending.set(id, resolve)
        this.post(request)
      })
      if (signal.aborted) throw new DOMException('Request aborted', 'AbortError')
      if (!this.connected || !result.status) throw new Error('Host unavailable')
      if (result.status === 204) return new Response(null, { status: 204 })
      if (image && result.status === 200) {
        if (typeof result.body !== 'string') throw new Error('Invalid image')
        const [metadata, encoded, extra] = result.body.split(',')
        const mime = /^data:(image\/[\w.+-]+);base64$/.exec(metadata ?? '')?.[1]
        if (!mime || mime.toLowerCase() === 'image/svg+xml' || !encoded || extra !== undefined) throw new Error('Invalid image')
        const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0))
        return new Response(bytes, { headers: { 'Content-Type': mime } })
      }
      return new Response(JSON.stringify(result.body), {
        status: result.status,
        headers: { 'Content-Type': 'application/json' },
      })
    } finally {
      signal.removeEventListener('abort', cancel)
      this.pending.delete(id)
    }
  }

  connect(sessionId: string): SessionSocket {
    if (!this.connected) throw new Error('Android workspace unavailable')
    const id = ++this.sequence
    const socket = new PhoneSocket(data => {
      if (data === undefined) {
        this.post({ type: 'close', id })
      } else {
        this.post({ type: 'send', id, data })
      }
    })
    this.sockets.set(id, socket)
    this.post({ type: 'connect', id, sessionId })
    return socket
  }
}

class PhoneSocket implements SessionSocket {
  readyState: number = WebSocket.CONNECTING
  onopen: SessionSocket['onopen'] = null
  onmessage: SessionSocket['onmessage'] = null
  onerror: SessionSocket['onerror'] = null
  onclose: SessionSocket['onclose'] = null

  constructor(private readonly write: (data?: string) => void) {}

  send(data: string) {
    if (this.readyState !== WebSocket.OPEN) throw new Error('Session disconnected')
    this.write(data)
  }

  close() {
    if (this.readyState >= WebSocket.CLOSING) return
    // Placeholder cleanup needs confirmation from the underlying native socket.
    this.readyState = WebSocket.CLOSING
    this.write()
  }

  receive(event: { type: 'open' | 'closed' } | { type: 'message'; data: string }) {
    if (event.type === 'open') {
      if (this.readyState !== WebSocket.CONNECTING) return
      this.readyState = WebSocket.OPEN
      this.onopen?.(new Event('open'))
    } else if (event.type === 'message') {
      if (this.readyState !== WebSocket.OPEN) return
      this.onmessage?.(new MessageEvent('message', { data: event.data }))
    } else {
      this.readyState = WebSocket.CLOSED
      this.onclose?.(new CloseEvent('close'))
    }
  }
}
