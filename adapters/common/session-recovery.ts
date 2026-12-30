import type { AdapterHttpClient, SessionAccess } from './http-client.js'
import { formatImStatus } from './format.js'
import { BINDING_CHANGED_NOTICE, sameSessionBinding, SessionStoreError, type SessionEntry, type SessionStore } from './session-store.js'
import type { ServerMessage, WsBridge } from './ws-bridge.js'

export type SessionRestoreResult =
  | { status: 'restored'; session: SessionEntry; owner?: AbortSignal }
  | { status: 'missing' }
  | { status: 'unavailable'; session?: SessionEntry; notice?: string }

export const SESSION_RECONNECT_NOTICE = '暂时无法连接原会话，已保留会话和工作目录，请稍后重试。'

export function sessionRestoreNotice(result: Exclude<SessionRestoreResult, { status: 'restored' }>): string {
  return result.status === 'missing' ? formatImStatus(null) : result.notice ?? SESSION_RECONNECT_NOTICE
}

export function checkSessionBinding(chatId: string, store: SessionStore, expected?: SessionEntry | null) {
  const session = store.get(chatId)
  if (expected !== undefined && !sameSessionBinding(session, expected)) throw new SessionStoreError(BINDING_CHANGED_NOTICE)
  return session
}

export type SessionBinding = ReturnType<typeof captureSessionBinding>

type SessionSource = Pick<SessionEntry, 'sessionId' | 'workDir'> & { updatedAt?: number }
const socketBindings = new WeakMap<AbortSignal, SessionSource>()

/** A reconnect can accept sends before its handler sees the first frame. */
export function inheritSocketBinding(previous: AbortSignal, next: AbortSignal): void {
  const source = socketBindings.get(previous)
  if (source) socketBindings.set(next, source)
}

/** The bridge preserves the handler across automatic reconnects to the same session. */
export function bindSessionHandler(
  chatId: string,
  bridge: Pick<WsBridge, 'onServerMessage'> & Partial<Pick<WsBridge, 'getSessionSignal' | 'getSessionId'>>,
  source: SessionSource,
  handler: (message: ServerMessage) => void | Promise<void>,
) {
  const record = () => {
    // A chat can select a different session while the previous socket reconnects.
    if (bridge.getSessionId && bridge.getSessionId(chatId) !== source.sessionId) return false
    const owner = bridge.getSessionSignal?.(chatId)
    if (owner && !socketBindings.has(owner)) socketBindings.set(owner, source)
    return true
  }
  record()
  bridge.onServerMessage(chatId, message => {
    if (record()) return handler(message)
  })
}

export function matchesSocketBinding(owner: AbortSignal | undefined, session: SessionEntry | null): boolean {
  const source = owner && socketBindings.get(owner)
  return !source || (session?.sessionId === source.sessionId && session.workDir === source.workDir &&
    (source.updatedAt === undefined || session.updatedAt === source.updatedAt))
}

/** Publish against the pre-create snapshot, then pin the same record to the new socket. */
export function connectCreatedSession(
  chatId: string,
  bridge: WsBridge,
  store: SessionStore,
  previous: SessionEntry | null,
  { sessionId, workDir }: Pick<SessionEntry, 'sessionId' | 'workDir'>,
  handler: (message: ServerMessage) => void | Promise<void>,
): SessionBinding {
  const published = store.set(chatId, sessionId, workDir, previous)
  const session = checkSessionBinding(chatId, store, published || undefined)
  if (session?.sessionId !== sessionId || session.workDir !== workDir) throw new SessionStoreError(BINDING_CHANGED_NOTICE)
  bridge.connectSession(chatId, sessionId)
  bindSessionHandler(chatId, bridge, session, handler)
  return captureSessionBinding(chatId, bridge, store, { session, owner: bridge.getSessionSignal(chatId) })
}

/** Keep the session and socket verified by recovery across the await back to the sender. */
export function captureSessionBinding(
  chatId: string,
  bridge: WsBridge,
  store: SessionStore,
  snapshot?: { session: SessionEntry; owner?: AbortSignal },
) {
  const session = snapshot ? snapshot.session : store.get(chatId)
  const owner = snapshot ? snapshot.owner : bridge.getSessionSignal(chatId)
  function assertUnchanged() {
    if (bridge.getSessionSignal(chatId) !== owner) throw new SessionStoreError(BINDING_CHANGED_NOTICE)
    checkSessionBinding(chatId, store, session)
  }
  function assertReady() {
    assertUnchanged()
    const connected = bridge.getSessionId(chatId)
    if (!session || owner?.aborted || !matchesSocketBinding(owner, session) ||
        (connected ? connected !== session.sessionId : !bridge.isSessionOpen(chatId, session.sessionId))) {
      throw new SessionStoreError(BINDING_CHANGED_NOTICE)
    }
  }
  return { session, assertUnchanged, assertReady }
}

/** /stop and /clear must act on the same socket the command restored. */
export function sessionCommandNotice(
  chatId: string,
  bridge: WsBridge,
  store: SessionStore,
  result: SessionRestoreResult,
): string | undefined {
  if (result.status !== 'restored') return sessionRestoreNotice(result)
  try {
    captureSessionBinding(chatId, bridge, store, result).assertReady()
  } catch (error) {
    if (error instanceof SessionStoreError) return error.message
    throw error
  }
}

type BridgeSessionOps = Pick<
  WsBridge,
  | 'connectSession'
  | 'getSessionId'
  | 'hasSession'
  | 'isSessionOpen'
  | 'onServerMessage'
  | 'resetSession'
  | 'waitForOpen'
> & Partial<Pick<WsBridge, 'markActive' | 'getSessionSignal'>>

type RestoreStoredSessionBindingOptions = {
  chatId: string
  bridge: BridgeSessionOps
  sessionStore: Pick<SessionStore, 'delete' | 'get'>
  httpClient: Pick<AdapterHttpClient, 'sessionExists'> &
    Partial<Pick<AdapterHttpClient, 'sessionAccess' | 'resolveAllowedProjectPath'>>
  onServerMessage: (msg: ServerMessage) => void | Promise<void>
  logPrefix: string
  clearTransientState?: () => void
}

function resetStaleBridge(
  chatId: string,
  bridge: BridgeSessionOps,
  clearTransientState?: () => void,
): void {
  if (!bridge.hasSession(chatId)) return
  bridge.resetSession(chatId)
  clearTransientState?.()
}

export async function restoreStoredSessionBinding(options: RestoreStoredSessionBindingOptions): Promise<SessionRestoreResult> {
  try {
    return await restoreBinding(options)
  } catch (error) {
    if (!(error instanceof SessionStoreError)) throw error
    console.warn(`${options.logPrefix} ${error.message}`)
    return { status: 'unavailable', notice: error.message }
  }
}

async function restoreBinding({
  chatId,
  bridge,
  sessionStore,
  httpClient,
  onServerMessage,
  logPrefix,
  clearTransientState,
}: RestoreStoredSessionBindingOptions): Promise<SessionRestoreResult> {
  const stored = sessionStore.get(chatId, { forRestore: true })
  if (!stored) {
    resetStaleBridge(chatId, bridge, clearTransientState)
    return { status: 'missing' }
  }

  const connection = () => bridge.getSessionSignal?.(chatId) ?? bridge.getSessionId(chatId)
  const changed = { status: 'unavailable', notice: BINDING_CHANGED_NOTICE } as const
  const restored = (): SessionRestoreResult => ({
    status: 'restored', session: stored, owner: bridge.getSessionSignal?.(chatId),
  })
  const reuse = (): SessionRestoreResult => {
    if (!matchesSocketBinding(bridge.getSessionSignal?.(chatId), stored)) return changed
    // The caller is about to use this socket; an idle sweep in between (an
    // attachment download, say) would close it under the send.
    bridge.markActive?.(chatId)
    return restored()
  }
  if (bridge.isSessionOpen(chatId, stored.sessionId)) return reuse()
  if (bridge.getSessionId(chatId) === stored.sessionId &&
      !matchesSocketBinding(bridge.getSessionSignal?.(chatId), stored)) return changed

  const before = connection()
  let access: SessionAccess = 'available'
  try {
    if (httpClient.sessionAccess) access = await httpClient.sessionAccess(stored.sessionId)
    else if (!await httpClient.sessionExists(stored.sessionId)) access = 'missing'
  } catch (err) {
    if (httpClient.resolveAllowedProjectPath && !httpClient.resolveAllowedProjectPath(stored.workDir)) {
      access = 'unavailable'
    }
    console.warn(
      `${logPrefix} Failed to verify stored session ${stored.sessionId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    )
  }

  // A concurrent selection can own the socket before its snapshot is persisted.
  if (connection() !== before) return changed
  if (access === 'unavailable') return { status: 'unavailable', session: stored }
  if (access === 'missing') {
    sessionStore.delete(chatId, stored)
    const hadBridgeSession = bridge.hasSession(chatId)
    resetStaleBridge(chatId, bridge, clearTransientState)
    if (!hadBridgeSession) clearTransientState?.()
    return { status: 'missing' }
  }

  // A transport failure is not evidence that the session was deleted. Keep
  // its binding so the next inbound message can retry the same session.
  if (!sameSessionBinding(sessionStore.get(chatId), stored)) return changed
  if (bridge.isSessionOpen(chatId, stored.sessionId)) return reuse()
  const currentSessionId = bridge.getSessionId(chatId)
  if (currentSessionId && currentSessionId !== stored.sessionId) {
    resetStaleBridge(chatId, bridge, clearTransientState)
  }
  try {
    bridge.connectSession(chatId, stored.sessionId)
    const owner = connection()
    bindSessionHandler(chatId, bridge, stored, onServerMessage)
    if (await bridge.waitForOpen(chatId)) {
      if (connection() !== owner) return changed
      if (!sameSessionBinding(sessionStore.get(chatId), stored)) {
        if (bridge.getSessionId(chatId) === stored.sessionId) resetStaleBridge(chatId, bridge, clearTransientState)
        return changed
      }
      return restored()
    }
  } catch (err) {
    if (err instanceof SessionStoreError) throw err
    console.warn(
      `${logPrefix} Failed to reconnect stored session ${stored.sessionId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    )
  }
  return { status: 'unavailable', session: stored }
}
