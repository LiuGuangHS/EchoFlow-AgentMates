import {
  isPhoneWorkspaceRoute,
  type PhonePage,
  type WorkspaceEvent,
  type WorkspaceRequest,
} from '../../../src/shared/phoneWorkspace'
import { ApiError, type ApiClient } from './client'
import { buildSocketOptions } from './connection'
import { validateEncodedMessageSize } from './chatComposer'
import { phoneId } from './localRuntime'
import type { SocketFactory, SocketLike } from './sessionTransport'

type WorkspaceHost = {
  client: ApiClient
  credential: string
  projectRoot?: string
  socketFactory: SocketFactory
  post(event: WorkspaceEvent): void
  navigate(page: PhonePage): void
  openFiles(sessionId: string): void
  startup(ready: boolean): void
  setBackEnabled(enabled: boolean): void
}

const sessionIdPattern = /^[\w-]{1,64}$/

// Only the packaged renderer owns this channel. It supplies relative paths,
// never a host, a credential, redirect behavior, or a socket URL.
function allowedPath(client: ApiClient, method: string, path: string) {
  if (typeof path !== 'string' || !path.startsWith('/api/') || /[\\#\s]/.test(path)) return false
  const url = new URL(path, client.host.url)
  if (url.pathname !== path.split('?')[0] || url.origin !== client.host.url) return false
  if (isPhoneWorkspaceRoute(method, url.pathname)) return true
  if (client.host.id === phoneId) return false
  if (method === 'POST') return url.pathname === '/api/providers/official'
  if (method !== 'GET') return false
  if (url.pathname === '/api/sessions/repository-context') return true
  if (url.pathname === '/api/filesystem/browse')
    return [...url.searchParams.keys()].every(key => key === 'path')
  return /^\/api\/(agents|tasks|teams|workflows|connectors|activity-stats(\/[\w-]+)?)$/.test(url.pathname)
}

export function createWorkspaceBridge(host: WorkspaceHost) {
  const { client } = host
  const pending = new Map<number, AbortController>()
  const sockets = new Map<number, SocketLike>()
  let active = true
  let connected = false
  let lastId = 0

  function close(id: number) {
    const socket = sockets.get(id)
    sockets.delete(id)
    socket?.close()
  }

  function connect(id: number, sessionId: string) {
    try {
      if (typeof sessionId !== 'string' || !sessionIdPattern.test(sessionId)) throw new Error('Invalid session')
      const options = buildSocketOptions(client.host, host.credential, sessionId, 'native')
      // The desktop renderer consumes inline tool images. The native composer requests refs.
      const endpoint = new URL(options.url)
      endpoint.searchParams.delete('media')
      const socket = host.socketFactory({ ...options, url: endpoint.toString() })
      sockets.set(id, socket)
      socket.onopen = () => {
        if (sockets.get(id) === socket) host.post({ type: 'open', id })
      }
      socket.onmessage = event => {
        if (sockets.get(id) === socket && typeof event.data === 'string')
          host.post({ type: 'message', id, data: event.data })
      }
      socket.onclose = () => {
        if (sockets.get(id) !== socket) return
        sockets.delete(id)
        host.post({ type: 'closed', id })
      }
    } catch {
      host.post({ type: 'closed', id })
    }
  }

  async function request({ id, path, method, body, image }: Extract<WorkspaceRequest, { type: 'request' }>) {
    const controller = new AbortController()
    const { signal } = controller
    pending.set(id, controller)
    try {
      if (!allowedPath(client, method, path)) throw new ApiError('Unsupported route', 404)
      let value: unknown
      if (image && method === 'GET') {
        const url = new URL(path, client.host.url)
        const variant = url.searchParams.get('variant') === 'full' ? 'full' : 'thumb'
        url.searchParams.delete('variant')
        value = await client.image(url.pathname + url.search, variant, { signal })
      } else {
        value = await client.request(path, { method, body, signal })
      }
      if (!signal.aborted) host.post({ type: 'response', id, status: value === undefined ? 204 : 200, body: value })
    } catch (error) {
      if (signal.aborted) return
      const status = error instanceof ApiError ? error.status : 0
      const body = error instanceof ApiError ? { message: error.message, code: error.code } : undefined
      host.post({ type: 'response', id, status, body })
    } finally {
      pending.delete(id)
    }
  }

  function receive(data: string) {
    if (!active) return
    let message: WorkspaceRequest
    try {
      message = JSON.parse(data)
    } catch {
      return
    }
    if (!message || typeof message !== 'object') return
    if (message.type === 'hello') {
      if (connected) return
      connected = true
      host.post({ type: 'welcome', name: client.host.name, projectRoot: client.host.id === phoneId ? host.projectRoot : undefined })
      return
    }
    if (!connected) return
    if ('id' in message && (!Number.isSafeInteger(message.id) || message.id <= 0)) return
    if (message.type === 'request' || message.type === 'connect') {
      if (!(message.id > lastId)) return
      lastId = message.id
    }
    switch (message.type) {
      case 'ready':
      case 'failed':
        host.startup(message.type === 'ready')
        break
      case 'backEnabled':
        host.setBackEnabled(message.enabled === true)
        break
      case 'navigate':
        if (['hosts', 'settings', 'dashboard', 'phone'].includes(message.page)) host.navigate(message.page)
        break
      case 'files':
        if (typeof message.sessionId === 'string' && sessionIdPattern.test(message.sessionId))
          host.openFiles(message.sessionId)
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
        const socket = sockets.get(message.id)
        try {
          if (socket?.readyState !== 1 || typeof message.data !== 'string') throw new Error('Disconnected')
          validateEncodedMessageSize(message.data, client.host.auth)
          socket.send(message.data)
        } catch {
          close(message.id)
          host.post({ type: 'closed', id: message.id })
        }
      }
    }
  }

  return {
    receive,
    dispose() {
      active = false
      for (const controller of pending.values()) controller.abort()
      for (const id of sockets.keys()) close(id)
    },
  }
}
