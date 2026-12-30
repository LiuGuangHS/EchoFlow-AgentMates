import { resolve } from 'node:path'

type Inbox = {
  startUdsMessaging(path: string, options: { isExplicit: boolean }): Promise<void>
  getDefaultUdsSocketPath?(): string
  getUdsMessagingSocketPath(): string | undefined
  setOnEnqueue(callback: () => void): void
}

export class PeerInboxError extends Error {}

// A parent can pass its socket in the environment. Only a successful bind
// in this process owns SDK replay, queue wakeups and the init announcement.
type Binding = { inbox: Inbox, path: string, requestedPath: string | undefined }
let binding: Binding | undefined

function resolveInbox(source: Inbox | { __stubMissing: true }) {
  if ('__stubMissing' in source) return null
  if (
    typeof source.startUdsMessaging !== 'function' ||
    typeof source.getUdsMessagingSocketPath !== 'function' ||
    typeof source.setOnEnqueue !== 'function'
  ) return null
  return source
}

function validPath(path: unknown): path is string {
  return typeof path === 'string' && path.trim().length > 0
}

export async function startPeerInbox(requestedPath?: string) {
  const isExplicit = requestedPath !== undefined
  const source = await import('./udsMessaging.js').catch(() => null)
  const inbox = source && resolveInbox(source)
  if (!inbox) {
    if (isExplicit) throw new PeerInboxError('UDS messaging is unavailable in this build.')
    return
  }

  try {
    const path = requestedPath ?? inbox.getDefaultUdsSocketPath?.()
    if (validPath(path)) {
      const target = resolve(path)
      await inbox.startUdsMessaging(path, { isExplicit })
      const bound = inbox.getUdsMessagingSocketPath()
      if (validPath(bound) && resolve(bound) === target) {
        binding = { inbox, path: bound, requestedPath }
        return
      }
    }
  } catch {
    // An optional auto-bind may fail on unsupported platforms.
  }
  if (isExplicit) throw new PeerInboxError('UDS messaging could not bind the requested socket.')
}

function stillBound(owner: Binding) {
  try {
    return binding === owner && owner.inbox.getUdsMessagingSocketPath() === owner.path
  } catch {
    return false
  }
}

export function getPeerInboxPath(requestedPath?: string) {
  if (requestedPath !== undefined && binding?.requestedPath !== requestedPath) {
    throw new PeerInboxError('UDS messaging did not bind the requested socket.')
  }
  if (!binding) return
  if (stillBound(binding)) return binding.path
  if (binding.requestedPath !== undefined) throw new PeerInboxError('UDS messaging lost the requested socket.')
  binding = undefined
}

export function onPeerEnqueue(wake: () => void) {
  const owner = binding
  if (!owner || !getPeerInboxPath()) return
  try {
    owner.inbox.setOnEnqueue(() => {
      // Registration can synchronously flush queued notifications and then
      // fail. Check ownership only after the setter has finished.
      queueMicrotask(() => {
        if (stillBound(owner)) wake()
      })
    })
    // A listener can be installed while its socket is being replaced.
    if (stillBound(owner)) return
  } catch {
    // A failed listener must never authorize a prompt on an explicit socket.
  }
  binding = undefined
  if (owner.requestedPath !== undefined) throw new PeerInboxError('UDS messaging could not listen on the requested socket.')
}
