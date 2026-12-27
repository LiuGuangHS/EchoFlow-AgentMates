import type { PhoneMethod, PhonePage, WorkspaceEvent, WorkspaceRequest } from '../../../src/shared/phoneWorkspace'

type NativePort = { postMessage(data: string): void }
type Request = Extract<WorkspaceRequest, { type: 'request' }>
type HostResponse = Extract<WorkspaceEvent, { type: 'response' }>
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

export function getPhoneWorkspace() {
  return workspace
}

/** Runs only in the renderer built for the bundled Android view. */
export async function initializePhoneWorkspace() {
  if (import.meta.env?.MODE !== 'phone-workspace') return
  const port = (window as Window & { AgentMates?: NativePort }).AgentMates
  if (!port) throw new Error('Missing Android workspace host')
  workspace = new PhoneWorkspace(port)
  await workspace.start()
}

/** A view has exactly one native host. Switching devices destroys the entire view. */
export class PhoneWorkspace {
  name = ''
  projectRoot?: string
  private sequence = 0
  private readonly pending = new Map<number, { resolve(event: HostResponse): void }>()
  private readonly sockets = new Map<number, PhoneSocket>()

  constructor(private readonly port: NativePort) {}

  private post(message: WorkspaceRequest) {
    this.port.postMessage(JSON.stringify(message))
  }

  start() {
    return new Promise<void>((resolve, reject) => {
      let connected = false
      const timeout = window.setTimeout(() => {
        window.removeEventListener('message', receive)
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
          if (connected || typeof event.name !== 'string') return
          if (event.projectRoot !== undefined && typeof event.projectRoot !== 'string') return
          connected = true
          clearTimeout(timeout)
          this.name = event.name
          this.projectRoot = event.projectRoot
          resolve()
          return
        }
        if (!connected) return
        if (event.type === 'back') {
          window.history.back()
          return
        }
        const { id } = event
        if (!Number.isSafeInteger(id) || id <= 0 || id > this.sequence) return
        if (event.type === 'response') {
          const { status } = event
          if (status !== 0 && (!Number.isInteger(status) || status < 200 || status > 599)) return
          this.pending.get(id)?.resolve(event)
          return
        }
        if (event.type === 'open' || event.type === 'closed' ||
            (event.type === 'message' && typeof event.data === 'string')) {
          this.sockets.get(id)?.receive(event)
          if (event.type === 'closed') this.sockets.delete(id)
        }
      }
      window.addEventListener('message', receive)
      window.addEventListener('pagehide', () => window.removeEventListener('message', receive), { once: true })
      this.post({ type: 'hello' })
    })
  }

  startup(type: 'ready' | 'failed') {
    this.post({ type })
  }

  openFiles(sessionId: string) {
    this.post({ type: 'files', sessionId })
  }

  navigate(page: PhonePage) {
    this.post({ type: 'navigate', page })
  }

  setBackEnabled(enabled: boolean) {
    this.post({ type: 'backEnabled', enabled })
  }

  async request(method: PhoneMethod, path: string, signal: AbortSignal, body?: unknown, image?: boolean) {
    const id = ++this.sequence
    const request: Request = { type: 'request', id, path, method, body, image }
    if (signal.aborted) throw new DOMException('Request aborted', 'AbortError')
    const cancel = () => {
      this.post({ type: 'cancel', id })
      this.pending.get(id)?.resolve({ type: 'response', id, status: 0 })
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const result = await new Promise<HostResponse>(resolve => {
        this.pending.set(id, { resolve })
        this.post(request)
      })
      if (signal.aborted) throw new DOMException('Request aborted', 'AbortError')
      if (!result.status) throw new Error('Host unavailable')
      if (image && result.status === 200 && typeof result.body === 'string') {
        const [metadata, encoded] = result.body.split(',')
        if (!encoded || !metadata?.startsWith('data:image/')) throw new Error('Invalid image')
        const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0))
        return new Response(bytes, { headers: { 'Content-Type': metadata.slice(5).split(';')[0]! } })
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
    const id = ++this.sequence
    const socket = new PhoneSocket(data => {
      if (data === undefined) {
        this.sockets.delete(id)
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
    if (this.readyState === WebSocket.CLOSED) return
    this.write()
    this.receive({ type: 'closed' })
  }

  receive(event: { type: 'open' | 'closed' } | { type: 'message'; data: string }) {
    if (event.type === 'open') {
      this.readyState = WebSocket.OPEN
      this.onopen?.(new Event('open'))
    } else if (event.type === 'message') {
      this.onmessage?.(new MessageEvent('message', { data: event.data }))
    } else {
      this.readyState = WebSocket.CLOSED
      this.onclose?.(new CloseEvent('close'))
    }
  }
}
