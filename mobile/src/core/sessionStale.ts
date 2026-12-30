import { isPhoneWorkspaceSession, type PhoneSessionInvalidation } from '../../../src/shared/phoneWorkspace'
import { forgetSessionResults } from '../ui/results/resultsCache'
import type { ApiClient } from './client'
import { sessionHistory } from './historyCache'

export type SessionMutationState = PhoneSessionInvalidation['state']
type Listener = (sessionId: string, state: SessionMutationState) => void | Promise<void>
type Workspace = { client: ApiClient; notify?: Listener; starting?: Map<string, Mutation> }
type NativeChat = {
  client: ApiClient
  sessionId: string
  notify(state: SessionMutationState): void
  pending?: Mutation
}
type Mutation = {
  client: ApiClient
  sessionId: string
  pending: number
  deleted: boolean
}

let workspace: Workspace | undefined
const nativeChats = new Set<NativeChat>()
// Native focus and renderer startup consume the same change independently.
const mutations = new Map<string, Mutation>()
const stale = new Map<string, ApiClient | undefined>()
const key = (hostId: string, sessionId: string) => JSON.stringify([hostId, sessionId])

function matches(client: ApiClient, other: ApiClient) {
  return client === other || (client.host.id === other.host.id && client.sameConnection(other))
}

/** Each mounted route owns a separate resumable stream, including routes below the current one. */
export function watchSessionMutations(client: ApiClient, sessionId: string, notify: NativeChat['notify']) {
  const chat: NativeChat = { client, sessionId, notify }
  nativeChats.add(chat)
  return () => { nativeChats.delete(chat) }
}

async function publish(scope: string, change: Mutation) {
  if (change.client.host.page || !isPhoneWorkspaceSession(change.sessionId)) {
    if (!change.pending) mutations.delete(scope)
    return
  }
  const binding = workspace
  if (!binding?.notify || !matches(change.client, binding.client)) return
  const state = change.pending ? 'pending' : change.deleted ? 'deleted' : 'changed'
  try {
    const posted = binding.notify(change.sessionId, state)
    if (posted) await posted
  } catch {
    // The native write proceeds independently. Leave the latest state for the next welcome.
    return
  }
  if (state === 'pending' || workspace !== binding || mutations.get(scope) !== change) return
  if (binding.starting) binding.starting.set(scope, change)
  else mutations.delete(scope)
}

/** A covered document still owns its session sockets. Rebinding retires callbacks before draft restoration. */
export function bindSessionMutations(client: ApiClient) {
  const binding: Workspace = { client, starting: new Map() }
  workspace = binding
  for (const [scope, change] of mutations) {
    if (change.client.host.id === client.host.id && !matches(change.client, client)) mutations.delete(scope)
  }
  for (const [scope, owner] of stale) {
    if (owner?.host.id === client.host.id && !matches(owner, client)) stale.delete(scope)
  }
  return {
    welcome(notify: Listener) {
      if (workspace !== binding || binding.notify || client.host.page) return
      binding.notify = notify
      for (const [scope, change] of mutations) void publish(scope, change)
    },
    ready() {
      if (workspace !== binding || !binding.starting) return
      // The renderer registers its listener before ready. A failed startup must leave changes for the next welcome.
      for (const [scope, change] of binding.starting) {
        if (mutations.get(scope) === change) mutations.delete(scope)
      }
      binding.starting = undefined
    },
    dispose() {
      if (workspace === binding) workspace = undefined
    },
  }
}

export function beginSessionMutation(client: ApiClient, sessionId: string): (state?: 'changed' | 'deleted') => void {
  const hostId = client.host.id
  const scope = key(hostId, sessionId)
  if (workspace?.client.host.id === hostId && !matches(client, workspace.client)) return () => {}
  const readers = [...nativeChats].filter(chat => chat.sessionId === sessionId && matches(client, chat.client))
  const previous = mutations.get(scope)
  const pending = previous?.pending && matches(previous.client, client) ? previous : readers.find(chat => chat.pending)?.pending
  const change = pending ?? {
    client, sessionId, pending: 0, deleted: false,
  }
  mutations.set(scope, change)
  change.pending++
  // Retire old streams synchronously, before the writer starts its HTTP request.
  for (const chat of readers) {
    chat.pending = change
    chat.notify('pending')
  }
  void publish(scope, change)
  let finished = false
  return (state = 'changed') => {
    if (finished) return
    finished = true
    change.deleted ||= state === 'deleted'
    if (--change.pending) return
    // Only the current binding owns shared caches. Other connections still settle their own retired streams.
    if (mutations.get(scope) === change) {
      sessionHistory.forget(hostId, sessionId)
      forgetSessionResults(hostId, sessionId)
      stale.set(scope, client)
      void publish(scope, change)
    }
    // A newer visit must not inherit an earlier route's deletion or consume its notification.
    for (const chat of nativeChats) {
      if (chat.pending !== change) continue
      chat.pending = undefined
      chat.notify(change.deleted ? 'deleted' : 'changed')
    }
  }
}

export function markSessionStale(hostId: string, sessionId: string) {
  stale.set(key(hostId, sessionId), undefined)
}

/** 取走标记：返回 true 表示需要重新读取，之后再调用返回 false。 */
export function takeSessionStale(hostId: string, sessionId: string, client?: ApiClient) {
  const scope = key(hostId, sessionId)
  // A marker from an earlier write cannot establish that the current one settled.
  if (mutations.get(scope)?.pending) return false
  const owner = stale.get(scope)
  if (client && (client.host.id !== hostId || (owner && !matches(owner, client)))) return false
  return stale.delete(scope)
}
