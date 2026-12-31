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
type Binding = {
  inbox: Inbox
  path: string
  requestedPath: string | undefined
  stopped?: boolean
  listener?: symbol
}
let binding: Binding | undefined
let bindAttempt = 0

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
  // Retire the previous listener before the first await. A late completion
  // cannot claim a newer socket, even when both requests used the same path.
  const attempt = ++bindAttempt
  binding = undefined
  const isExplicit = requestedPath !== undefined
  const source = await import('./udsMessaging.js').catch(() => null)
  const inbox = source && resolveInbox(source)
  if (!inbox) {
    if (isExplicit) throw new PeerInboxError('UDS messaging is unavailable in this build.')
    return
  }

  try {
    const path = requestedPath ?? inbox.getDefaultUdsSocketPath?.()
    if (validPath(path) && attempt === bindAttempt) {
      const target = resolve(path)
      await inbox.startUdsMessaging(path, { isExplicit })
      const bound = inbox.getUdsMessagingSocketPath()
      if (attempt === bindAttempt && validPath(bound) && resolve(bound) === target) {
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
  if (binding !== owner || owner.stopped) return false
  try {
    if (owner.inbox.getUdsMessagingSocketPath() === owner.path) {
      return binding === owner && !owner.stopped
    }
  } catch {
    // A failed lookup also loses proof of ownership.
  }
  // A subsequent listener may reuse this name. Only a fresh bind can own it.
  owner.stopped = true
  return false
}

export function getPeerInboxPath(requestedPath?: string) {
  const owner = binding
  if (requestedPath !== undefined && owner?.requestedPath !== requestedPath) {
    throw new PeerInboxError('UDS messaging did not bind the requested socket.')
  }
  if (!owner) return
  if (stillBound(owner)) return owner.path
  if (owner.requestedPath !== undefined) throw new PeerInboxError('UDS messaging lost the requested socket.')
  if (binding === owner) binding = undefined
}

export function onPeerEnqueue(wake: () => void) {
  const owner = binding
  if (!owner || !getPeerInboxPath()) return
  const listener = Symbol()
  owner.listener = listener
  try {
    owner.inbox.setOnEnqueue(() => {
      // Registration can flush pending notifications and then fail. Both
      // the setter and the socket lookup can re-enter listener registration.
      queueMicrotask(() => {
        if (stillBound(owner) && owner.listener === listener) wake()
      })
    })
    // A listener can be installed while its socket is being replaced.
    if (stillBound(owner)) return
  } catch {
    // A failed listener must never authorize a prompt on an explicit socket.
  }
  if (binding === owner && owner.listener === listener) binding = undefined
  if (owner.requestedPath !== undefined) throw new PeerInboxError('UDS messaging could not listen on the requested socket.')
}
