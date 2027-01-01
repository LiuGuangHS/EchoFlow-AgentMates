import { ProjectPicker, formatProjectPicker } from './project-selection-router.js'
/**
 * Shared IM chat runtime.
 *
 * Telegram / Feishu / WeChat / DingTalk / WhatsApp each grew their own copy of
 * the same loop: pair the sender, route slash commands, restore or create the
 * session, forward the message, then translate the server's stream back into
 * platform messages. Every copy has independently regressed at least once.
 *
 * This module owns that loop once. A platform supplies a {@link ChatPort} —
 * how to say something, how to open a streaming reply, optionally how to send
 * an image — and keeps its transport, auth and media details to itself. The
 * runtime never imports a platform SDK, so it is testable with a fake port.
 *
 * Platforms interpret reply anchors; the runtime carries them across queued
 * inbound work and the corresponding server turn.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import * as path from 'node:path'
import { enqueueInboundPowerActivity, type InboundPowerLease } from './inbound-power-activity.js'
import { adapterMigrationLifecycle } from './migration-lifecycle.js'
import {
  getConfiguredWorkDir,
  type AdapterConfig,
  type AdapterPlatformConfig,
} from './config.js'
import { formatImHelp, formatImPrompt, formatImStatus, formatPermissionRequest } from './format.js'
import type { AdapterHttpClient } from './http-client.js'
import { MessageBuffer } from './message-buffer.js'
import type { MessageDedup } from './message-dedup.js'
import { isAllowedUser, tryPair, type ImPlatform } from './pairing.js'
import { PAIRING_REQUIRED, PAIRING_SUCCESS } from './pairing-notice.js'
import {
  formatPermissionInstructions,
  type PermissionDecision,
} from './permission.js'
import {
  captureSessionBinding, checkSessionBinding, matchesSocketBinding,
  restoreStoredSessionBinding, sessionCommandNotice, sessionRestoreNotice,
  type SessionBinding, type SessionRestoreResult,
} from './session-recovery.js'
import { connectAndPublishSession, SessionSelectionController } from './session-selection.js'
import {
  captureImPermissionCommands,
  formatImPermissionSubmissionNotice,
  submitImPermissionDecision,
  syncImPermissionState,
} from './permission-sync.js'
import { BINDING_CHANGED_NOTICE, sameSessionBinding, SessionStoreError, type SessionEntry, type SessionStore } from './session-store.js'
import { isRuntimeGuideRejection, type AttachmentRef, type ServerMessage, type WsBridge } from './ws-bridge.js'
import { ImageBlockWatcher } from './attachment/image-block-watcher.js'
import { loadSafeOutboundImage } from './attachment/outbound-image.js'
import type { PendingUpload } from './attachment/attachment-types.js'

// A rebuild crosses three bindings: the failed socket, the gap after reset,
// and the newly connected socket. A /resume can take ownership at any await.
export class SessionRebuild {
  private static readonly byChat = new WeakMap<object, SessionRebuild>()
  private owner: AbortSignal | undefined
  private opening?: AbortSignal
  private binding: SessionEntry | null

  constructor(
    private bridge: WsBridge,
    private store: SessionStore,
    private chatId: string,
    private readonly currentChat: () => object | undefined,
  ) {
    this.owner = bridge.getSessionSignal(chatId)
    this.binding = store.get(chatId)
    const chat = currentChat()
    if (chat) SessionRebuild.byChat.set(chat, this)
  }

  /** A project lookup may span this chat's own rebuild. Only that operation's
   * verified successor can take the place of the original expected binding. */
  static beforeSelection(store: SessionStore, chatId: string, bridge: WsBridge, chat?: object) {
    const previous = store.get(chatId)
    const socket = bridge.getSessionSignal(chatId)
    const active = chat && SessionRebuild.byChat.get(chat)
    const tracked = active && sameSessionBinding(previous, active.binding) ? active : undefined
    return () => {
      const current = bridge.getSessionSignal(chatId)
      const rebuild = chat && SessionRebuild.byChat.get(chat) === tracked ? tracked : undefined
      const successor = rebuild?.isCurrent() ? rebuild : undefined
      // A manual choice can supersede this chat's own pending rebuild.
      if (current && current === rebuild?.opening) bridge.resetSession(chatId)
      else if (!successor && current !== socket) throw new SessionStoreError(BINDING_CHANGED_NOTICE)
      if (chat && rebuild) SessionRebuild.byChat.delete(chat)
      return successor ? successor.binding : previous
    }
  }

  trackOpening = (owner: AbortSignal): void => {
    this.opening = owner
  }

  get workDir(): string | undefined {
    return this.binding?.workDir
  }

  deleteIfCurrent(): boolean {
    if (!this.binding || !this.isCurrent()) return false
    this.store.delete(this.chatId, this.binding)
    return true
  }

  expectBinding(binding: SessionEntry | null): void {
    this.opening = undefined
    this.binding = binding
    this.owner = this.bridge.getSessionSignal(this.chatId)
  }

  isCurrent(): boolean {
    const chat = this.currentChat()
    return !!chat && SessionRebuild.byChat.get(chat) === this &&
      !this.owner?.aborted && this.bridge.getSessionSignal(this.chatId) === this.owner &&
      matchesSocketBinding(this.owner, this.binding) &&
      this.bridge.getSessionId(this.chatId) === (this.binding?.sessionId ?? null) &&
      sameSessionBinding(this.store.get(this.chatId), this.binding)
  }
}

type SessionCreationDeps = {
  bridge: WsBridge
  sessionStore: SessionStore
  httpClient: AdapterHttpClient
  onServerMessage: (chatId: string, message: ServerMessage) => Promise<void>
  clearTransientState: (chatId: string) => void
  notify: (text: string, warning?: boolean) => Promise<unknown>
}

/** Issue one POST. Nothing on the old socket is disturbed by an uncertain response. */
export async function createBoundSession(
  deps: SessionCreationDeps,
  chatId: string,
  workDir: string,
  expected: SessionEntry | null | undefined,
  rebuild?: SessionRebuild,
): Promise<SessionBinding | false> {
  const { bridge, sessionStore } = deps
  try {
    const previous = checkSessionBinding(chatId, sessionStore, expected)
    const before = bridge.getSessionSignal(chatId)
    rebuild?.expectBinding(null)
    const id = await deps.httpClient.createSession(workDir)
    if (rebuild && !rebuild.isCurrent()) return false
    if (bridge.getSessionSignal(chatId) !== before) throw new SessionStoreError(BINDING_CHANGED_NOTICE)
    checkSessionBinding(chatId, sessionStore, previous)
    const result = await connectAndPublishSession(deps, chatId, { id, workDir }, previous, 'create', rebuild?.trackOpening)
    if (!result.ok) {
      if (result.message === BINDING_CHANGED_NOTICE) throw new SessionStoreError(result.message)
      if (!rebuild || rebuild.isCurrent()) await deps.notify(result.message, true)
      return false
    }
    const session = result.published
    if (!session || session.sessionId !== id || session.workDir !== workDir) throw new SessionStoreError(BINDING_CHANGED_NOTICE)
    const target = captureSessionBinding(chatId, bridge, sessionStore, { session, owner: result.owner })
    target.assertReady()
    rebuild?.expectBinding(session)
    return target
  } catch (err) {
    if (rebuild && !rebuild.isCurrent()) return false
    await deps.notify(`无法创建会话: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

export type ChatRuntimeState = {
  state: 'idle' | 'thinking' | 'streaming' | 'tool_executing' | 'permission_pending'
  verb?: string
  model?: string
  pendingPermissionCount: number
}

/** One assistant turn's outbound presentation. */
export interface ResponseStream {
  /** Incremental text. Called in order; the runtime batches deltas first. */
  append(delta: string): Promise<void>
  /** Last call for this turn. Always called exactly once per stream. */
  finish(): Promise<void>
}

export type OutboundImage = {
  buffer: Buffer
  mime: string
  alt?: string
}

/** A port may throw this only when it knows no part of the notice was delivered. */
export class NoticeNotDeliveredError extends Error {}

export interface ChatPort {
  platform: ImPlatform
  /** Log tag, e.g. `[WeCom]`. */
  logPrefix: string
  /** Human label used in pairing / authorization copy. */
  displayName?: string
  /** Out-of-band message: command output, permission prompt, error. */
  sendNotice(chatId: string, text: string): Promise<void>
  /** Open the presentation for one assistant turn. */
  createResponse(chatId: string): ResponseStream
  /** Optional: outbound image found in the Agent's markdown output. */
  sendImage?(chatId: string, image: OutboundImage): Promise<void>
  /** Optional: typing indicator / busy state. */
  setBusy?(chatId: string, busy: boolean): void
  /** Optional: platform teardown for a chat (e.g. drop cached reply context). */
  clearChat?(chatId: string): void
}

const replyAnchor = new AsyncLocalStorage<string | null | undefined>()

/** QQ message id or Slack thread timestamp for this asynchronous operation. */
export function currentReplyAnchor(): string | undefined {
  return replyAnchor.getStore() ?? undefined
}

/** One inbound user message, already normalized by the platform adapter. */
export type InboundChatMessage = {
  chatId: string
  userId: string | number
  displayName: string
  /** Stable per-message identity used for replay dedup. */
  dedupKey: string
  /** Null explicitly targets the main conversation. */
  replyAnchor?: string | null
  text: string
  attachments?: AttachmentRef[]
  /**
   * Deferred attachment download.
   *
   * Called only after dedup and the pairing gate have passed, and from inside
   * the per-chat queue. Downloading before that lets an unpaired stranger make
   * the adapter fetch bytes and write them under `<data-root>/im-downloads/`, and
   * lets a slow attachment overtake a text message sent after it.
   */
  loadAttachments?: () => Promise<AttachmentRef[]>
  /** Whether attachments exist, known before they are downloaded. */
  hasAttachments?: boolean
}

export type ImChatRuntimeOptions = {
  port: ChatPort
  config: AdapterConfig
  platformConfig: AdapterPlatformConfig
  bridge: WsBridge
  sessionStore: SessionStore
  httpClient: AdapterHttpClient
  defaultWorkDir: string
  dedup: MessageDedup
  /** Buffer window for streamed text. Platforms with edit-in-place replies
   *  want a short window; platforms that post discrete messages want a long
   *  one so a turn does not arrive as twenty separate chat bubbles. */
  flushIntervalMs?: number
  flushCharThreshold?: number
}

const HELP_ALIASES = new Set(['/help', '帮助'])
const STATUS_ALIASES = new Set(['/status', '状态'])
const PROJECTS_ALIASES = new Set(['/projects', '项目列表'])
const NEW_ALIASES = new Set(['/new', '新会话'])
const STOP_ALIASES = new Set(['/stop', '停止'])
const STOP_TARGET_CHANGED = '停止目标已变化，请核对当前任务后重试。'
const CLEAR_ALIASES = new Set(['/clear', '清空'])

/** Pin the command before the inbound queue, then pin the restored socket through the receipt. */
export function prepareClear(bridge: WsBridge, store: SessionStore, chatId: string) {
  const socket = bridge.getSessionSignal(chatId)
  let target: SessionBinding | SessionStoreError
  try {
    target = captureSessionBinding(chatId, bridge, store)
  } catch (error) {
    if (!(error instanceof SessionStoreError)) throw error
    target = error
  }
  return async (options: {
    restore: (id: string) => Promise<SessionRestoreResult>
    authorized: () => boolean
    onCleared: () => void
    emoji?: boolean
    lease?: InboundPowerLease
    replyAnchor?: string | null
  }): Promise<string | undefined> => {
    if (!options.authorized()) return
    if (target instanceof SessionStoreError) return target.message
    try {
      if (socket) target.assertReady()
      else target.assertUnchanged()
    } catch (error) {
      if (error instanceof SessionStoreError) return error.message
      throw error
    }

    const result = await options.restore(chatId)
    if (!options.authorized()) return
    if (result.status !== 'restored') return sessionRestoreNotice(result)
    if ((socket && socket !== result.owner) || !sameSessionBinding(result.session, target.session)) return BINDING_CHANGED_NOTICE
    // The same connected frame negotiates both stop targets and clear receipts.
    if (bridge.getStopTurnId(chatId) === undefined) {
      await bridge.waitForStopHandshake(chatId)
      if (!options.authorized()) return
    }
    const notice = sessionCommandNotice(chatId, bridge, store, result)
    if (notice) return notice

    const outcome = await bridge.sendClear(chatId, {
      powerActivityLeaseId: options.lease?.id,
      replyAnchor: options.replyAnchor,
      isCurrent: () => !sessionCommandNotice(chatId, bridge, store, result),
    })
    if (options.lease && outcome !== 'not_sent' && outcome !== 'unknown') options.lease.transferred = true
    if (!options.authorized()) return
    if (outcome === 'not_sent') return (options.emoji ? '⚠️ ' : '') + '无法发送 /clear，请先发送 /new 重新连接会话。'
    if (outcome === 'unconfirmed') return '已发送 /clear，当前主机无法确认清空结果，请核对原会话。'
    if (outcome === 'unknown') return '清空结果未确认，请核对原会话。'
    if (outcome === 'failed') return '清空失败，请检查原会话。'
    const changed = sessionCommandNotice(chatId, bridge, store, result)
    if (changed) return changed
    options.onCleared()
    return (options.emoji ? '🧹 ' : '') + '已清空当前会话上下文。'
  }
}

type StopResult = { sent: boolean; notice: string; receiptSocket?: AbortSignal }

/** Capture before the inbound queue. Recheck the binding and socket after restoration, at send time. */
export function prepareStop(bridge: WsBridge, store: SessionStore, chatId: string) {
  const socket = bridge.getSessionSignal(chatId)
  const turnId = bridge.getStopTurnId(chatId)
  let binding: SessionEntry | null | SessionStoreError
  try {
    binding = store.get(chatId)
  } catch (error) {
    if (!(error instanceof SessionStoreError)) throw error
    // Report a failed capture in the sender's queue slot, even if storage recovers first.
    binding = error
  }
  const changed = { sent: false, notice: STOP_TARGET_CHANGED }
  return async (
    restore: (id: string) => Promise<SessionRestoreResult>,
    platform: ImPlatform,
    userId: string | number,
  ): Promise<StopResult> => {
    if (!isAllowedUser(platform, userId)) return { sent: false, notice: PAIRING_REQUIRED }
    if (binding instanceof SessionStoreError) return { sent: false, notice: binding.message }
    // A stale command must not reset the live socket or open the new binding.
    try {
      if (socket?.aborted || socket !== bridge.getSessionSignal(chatId) || !sameSessionBinding(store.get(chatId), binding)) return changed
    } catch (error) {
      if (error instanceof SessionStoreError) return { sent: false, notice: error.message }
      throw error
    }
    const result = await restore(chatId)
    if (result.status !== 'restored') {
      return { sent: false, notice: sessionRestoreNotice(result) }
    }
    const owner = result.owner
    // A restored socket can be replaced before the queued sender resumes.
    const notice = sessionCommandNotice(chatId, bridge, store, result)
    if (notice) return { sent: false, notice }
    if (!socket && bridge.getStopTurnId(chatId) === undefined) {
      await bridge.waitForStopHandshake(chatId)
      const afterHandshake = sessionCommandNotice(chatId, bridge, store, result)
      if (afterHandshake) return { sent: false, notice: afterHandshake }
    }
    // Recovery can outlive the original sender's pairing.
    if (!isAllowedUser(platform, userId)) return { sent: false, notice: PAIRING_REQUIRED }
    const current = bridge.getStopTurnId(chatId)
    // Only an explicitly legacy peer may resume a cold stop on the same stored binding.
    const restoredLegacy = !socket && typeof current === 'symbol'
    if (!owner || owner.aborted || owner !== bridge.getSessionSignal(chatId) ||
        !sameSessionBinding(result.session, binding) ||
        result.session.sessionId !== bridge.getSessionId(chatId)) return changed
    if (!restoredLegacy && (socket !== owner || turnId !== current)) return changed
    if (current == null) {
      return { sent: false, notice: '当前没有可确认的停止目标，请查看 /status 后重试。' }
    }
    if (!bridge.sendStopGeneration(chatId)) {
      return { sent: false, notice: '停止信号发送失败，请检查连接后重试。' }
    }
    return { sent: true, notice: '已发送停止信号。', receiptSocket: typeof current === 'string' ? socket : undefined }
  }
}

/**
 * Drives one IM platform's chats against the desktop server.
 *
 * Instances are long-lived: one per adapter process, shared by every chat.
 */
export class ImChatRuntime {
  private readonly port: ChatPort
  private readonly config: AdapterConfig
  private readonly platformConfig: AdapterPlatformConfig
  private readonly bridge: WsBridge
  private readonly sessionStore: SessionStore
  private readonly httpClient: AdapterHttpClient
  private readonly defaultWorkDir: string
  private readonly dedup: MessageDedup
  private readonly flushIntervalMs: number
  private readonly flushCharThreshold: number

  private readonly runtimeStates = new Map<string, ChatRuntimeState>()
  private readonly buffers = new Map<string, MessageBuffer>()
  private readonly committedAnchors = new Map<string, Map<string, string | null>>()
  private readonly activeTurns = new Map<string, { ids: string[]; anchor?: string | null }>()
  private readonly openingPermissions = new Map<string, ServerMessage[]>()
  private readonly pendingStops = new WeakMap<AbortSignal, { count: number; anchor?: string | null }>()
  private readonly responses = new Map<string, ResponseStream>()
  private readonly pendingPermissions = new Map<string, Set<string>>()
  private readonly permissionNotices = new Map<string, Map<string, { retryable: boolean }>>()
  private readonly submittingPermissions = new Map<string, Set<string>>()
  private readonly pendingProjectSelection: ProjectPicker
  private readonly imageWatchers = new Map<string, ImageBlockWatcher>()
  private readonly sessionSelection: SessionSelectionController

  constructor(options: ImChatRuntimeOptions) {
    this.port = options.port
    this.config = options.config
    this.platformConfig = options.platformConfig
    this.bridge = options.bridge
    this.sessionStore = options.sessionStore
    this.httpClient = options.httpClient
    this.pendingProjectSelection = new ProjectPicker(this.httpClient)
    this.defaultWorkDir = options.defaultWorkDir
    this.dedup = options.dedup
    this.flushIntervalMs = options.flushIntervalMs ?? 800
    this.flushCharThreshold = options.flushCharThreshold ?? 320
    this.sessionSelection = new SessionSelectionController({
      httpClient: this.httpClient,
      bridge: this.bridge,
      sessionStore: this.sessionStore,
      sendNotice: (chatId, text) => this.port.sendNotice(chatId, text),
      onServerMessage: (chatId, message) => this.handleServerMessage(chatId, message),
      clearTransientState: (chatId) => this.clearTransientChatState(chatId),
      clearProjectSelection: (chatId) => { this.pendingProjectSelection.delete(chatId) },
      isBusy: (chatId) => this.getRuntimeState(chatId).state !== 'idle'
        || Boolean(this.pendingPermissions.get(chatId)?.size),
    })
  }

  /** The work dir a `/new` with no argument would use. Exposed for adapters
   *  that print it at startup. */
  get configuredWorkDir(): string {
    return this.defaultWorkDir || getConfiguredWorkDir(this.config, this.platformConfig)
  }

  // ---------- inbound ----------

  /**
   * Full inbound pipeline for one user message.
   *
   * Work runs on the per-chat FIFO so two fast messages cannot interleave
   * their session mutations. The returned promise settles when this message
   * has been handled; adapters normally ignore it, tests await it.
   */
  handleInbound(message: InboundChatMessage): Promise<void> {
    return replyAnchor.run(message.replyAnchor, () => this.admitInbound(message))
  }

  private admitInbound(message: InboundChatMessage): Promise<void> {
    const { chatId, dedupKey } = message
    if (!chatId || adapterMigrationLifecycle.isQuiescing) return Promise.resolve()
    if (dedupKey && !this.dedup.tryRecord(`${this.port.platform}:${dedupKey}`)) {
      return Promise.resolve()
    }

    const text = message.text.trim()
    const hasAttachments = message.hasAttachments
      ?? ((message.attachments?.length ?? 0) > 0 || Boolean(message.loadAttachments))
    if (!text && !hasAttachments) return Promise.resolve()

    // Unpaired strangers must not hold the host awake. Pair synchronously before
    // admission so the next message can observe the newly authorized sender.
    if (!isAllowedUser(this.port.platform, message.userId)) return this.handlePairing({ ...message, text }, hasAttachments)

    const stop = !hasAttachments && STOP_ALIASES.has(text) ? prepareStop(this.bridge, this.sessionStore, chatId) : undefined
    const clear = !hasAttachments && CLEAR_ALIASES.has(text) ? prepareClear(this.bridge, this.sessionStore, chatId) : undefined
    // A reply can wait for a power lease while a new prompt reuses the same ID.
    const decision = hasAttachments ? null : captureImPermissionCommands(this.pendingPermissions.get(chatId))(text)
    return enqueueInboundPowerActivity(
      this.httpClient,
      chatId,
      lease => this.routeInbound({ ...message, text }, hasAttachments, decision, lease, stop, clear),
      async err => {
        if (!stop && !clear) this.port.setBusy?.(chatId, false)
        const detail = err instanceof Error ? err.message : String(err)
        console.error(`${this.port.logPrefix} Failed to handle message for ${chatId}:`, err)
        await this.notifySafely(chatId, `处理消息失败：${detail}`)
      },
    )
  }

  private async handlePairing(message: InboundChatMessage, hasAttachments: boolean): Promise<void> {
    const { chatId, userId, displayName, text } = message
    const paired = !hasAttachments && tryPair(text, { userId, displayName }, this.port.platform)
    await this.notifySafely(chatId, paired ? PAIRING_SUCCESS : PAIRING_REQUIRED)
  }

  private async routeInbound(
    message: InboundChatMessage,
    hasAttachments: boolean,
    decision: PermissionDecision | null,
    lease?: InboundPowerLease,
    stop?: ReturnType<typeof prepareStop>,
    clear?: ReturnType<typeof prepareClear>,
  ): Promise<void> {
    const { chatId, userId, text } = message

    if (!isAllowedUser(this.port.platform, userId)) {
      await this.handlePairing(message, hasAttachments)
      return
    }

    if (stop) {
      const { notice, receiptSocket } = await stop(id => this.ensureExistingSession(id), this.port.platform, userId)
      if (receiptSocket) {
        // Replies have no request ID. Overlapping requests cannot be attributed to a thread.
        const pending = this.pendingStops.get(receiptSocket)
        this.pendingStops.set(receiptSocket, pending
          ? { count: pending.count + 1 }
          : { count: 1, anchor: replyAnchor.getStore() ?? null })
      }
      await this.port.sendNotice(chatId, notice)
      return
    }
    if (clear) {
      const notice = await clear({
        restore: id => this.ensureExistingSession(id),
        authorized: () => isAllowedUser(this.port.platform, userId),
        onCleared: () => {
          this.clearTransientChatState(chatId)
          this.getRuntimeState(chatId).state = 'thinking'
        },
        lease,
        replyAnchor: replyAnchor.getStore(),
      })
      if (notice) await this.port.sendNotice(chatId, notice)
      return
    }
    if (!hasAttachments && (await this.tryHandleCommand(chatId, text))) return

    if (decision) {
      if (!isAllowedUser(this.port.platform, userId)) return
      await this.applyPermissionDecision(chatId, decision)
      return
    }

    if (!hasAttachments && await this.sessionSelection.handleInput(chatId, text)) return

    if (!hasAttachments && this.pendingProjectSelection.has(chatId)) {
      if (text) await this.startNewSession(chatId, text)
      return
    }

    const target = await this.ensureSession(chatId)
    if (!target) return

    // Only now — sender authorized, session bound, still inside this chat's
    // queue — is it safe to pull the bytes down.
    const attachments = message.attachments
      ?? (message.loadAttachments ? await message.loadAttachments() : [])

    const effective = formatImPrompt(text, hasAttachments, attachments.length)
    if (!effective && attachments.length === 0) return

    if (!isAllowedUser(this.port.platform, userId)) return
    target.assertReady()
    this.port.setBusy?.(chatId, true)
    this.getRuntimeState(chatId).state = 'thinking'
    const sent = this.bridge.sendUserMessage(
      chatId,
      effective,
      attachments.length > 0 ? attachments : undefined,
      lease?.id,
      replyAnchor.getStore(),
    )
    // Socket send is not admission: the server releases this exact id only after
    // its own busy state takes over, including startup and rejection paths.
    if (sent && lease) lease.transferred = true
    if (!sent) {
      this.port.setBusy?.(chatId, false)
      this.getRuntimeState(chatId).state = 'idle'
      await this.port.sendNotice(chatId, '消息发送失败，连接可能已断开。请发送 /new 重新开始。')
    }
  }

  /** Returns true when `text` was a command and has been fully handled. */
  private async tryHandleCommand(chatId: string, text: string): Promise<boolean> {
    if (HELP_ALIASES.has(text)) {
      await this.port.sendNotice(chatId, formatImHelp())
      return true
    }
    if (STATUS_ALIASES.has(text)) {
      await this.port.sendNotice(chatId, await this.buildStatusText(chatId))
      return true
    }
    if (PROJECTS_ALIASES.has(text)) {
      await this.showProjectPicker(chatId)
      return true
    }
    if (NEW_ALIASES.has(text) || text.startsWith('/new ') || text.startsWith('新会话 ')) {
      const arg = text.startsWith('/new ')
        ? text.slice('/new '.length).trim()
        : text.startsWith('新会话 ')
          ? text.slice('新会话 '.length).trim()
          : ''
      await this.startNewSession(chatId, arg || undefined)
      return true
    }
    return false
  }

  private ownsChatBinding(chatId: string): boolean {
    const socket = this.bridge.getSessionSignal(chatId)
    return !socket || (!socket.aborted && matchesSocketBinding(socket, this.sessionStore.get(chatId)))
  }

  private async applyPermissionDecision(
    chatId: string,
    decision: PermissionDecision,
  ): Promise<void> {
    const pending = this.ownsChatBinding(chatId) ? this.pendingPermissions.get(chatId) : undefined
    const result = submitImPermissionDecision(
      chatId, decision, pending, this.submittingPermissions, this.bridge,
    )
    await this.port.sendNotice(chatId, formatImPermissionSubmissionNotice(result, decision.requestId))
  }

  // ---------- server stream ----------

  async handleServerMessage(chatId: string, msg: ServerMessage): Promise<void> {
    if ((msg.type === 'permission_request' || msg.type === 'permission_requests_snapshot' ||
        msg.type === 'permission_resolved' || (msg.type === 'error' && msg.requestId !== undefined)) &&
        !this.ownsChatBinding(chatId)) return
    // Stop acknowledgements belong to the command, even if another thread is replying now.
    if (msg.type === 'stop_accepted' || (msg.type === 'error' && msg.code === 'STOP_TARGET_CHANGED')) {
      const socket = this.bridge.getSessionSignal(chatId)
      if (!socket) return
      const pending = this.pendingStops.get(socket)
      if (!pending) return
      pending.count -= 1
      if (!pending.count) this.pendingStops.delete(socket)
      if (pending.anchor === undefined) return
      const notice = msg.type === 'stop_accepted' ? '服务端已接受停止请求，正在等待回合结束。' : STOP_TARGET_CHANGED
      await replyAnchor.run(pending.anchor, () => this.port.sendNotice(chatId, notice))
      return
    }
    const active = this.activeTurns.get(chatId)
    if (msg.type === 'input_committed') {
      if (active?.ids.includes(msg.messageUuid)) return
      let anchors = this.committedAnchors.get(chatId)
      if (!anchors) this.committedAnchors.set(chatId, anchors = new Map())
      anchors.set(msg.messageUuid, msg.replyAnchor)
      return
    }
    if (msg.type === 'connected') {
      this.openingPermissions.set(chatId, [])
      return
    }
    // syncPermissionRequests sends browser state and runtime approvals before
    // the receipts and turn snapshot that identify the reply destination.
    if (msg.type === 'browser_activity' || msg.type === 'runtime_turn' || msg.type === 'session_title_updated') return
    const opening = this.openingPermissions.get(chatId)
    if (opening && msg.type === 'permission_request' && msg.requestId.startsWith('runtime:')) {
      opening.push(msg)
      return
    }
    const owner = opening && this.bridge.getSessionSignal(chatId)
    const snapshot = msg.type === 'input_turn_snapshot'
    if (snapshot) await this.bindReplyTurn(chatId, msg)
    if (opening) {
      // Older servers may resume output or permissions without a turn snapshot.
      if (!snapshot && active) await this.finishReplyTurn(chatId)
      const anchor = this.activeTurns.get(chatId)?.anchor
      for (const request of opening) {
        if (this.openingPermissions.get(chatId) !== opening) return
        if (owner?.aborted || !this.ownsChatBinding(chatId)) break
        try {
          await replyAnchor.run(anchor, () => this.routeServerMessage(chatId, request))
        } catch (error) {
          console.error(`${this.port.logPrefix} Failed to deliver opening approval:`, error)
        }
      }
      if (this.openingPermissions.get(chatId) !== opening) return
      this.openingPermissions.delete(chatId)
      if (owner?.aborted) return
    }
    if (snapshot) return
    if (msg.type === 'input_turn_start' || msg.type === 'user_message_replay') return this.bindReplyTurn(chatId, msg)
    let rebuild: SessionRebuild | undefined
    if (msg.type === 'error' && typeof msg.message === 'string' && /Invalid.*signature.*thinking/i.test(msg.message)) {
      this.getRuntimeState(chatId)
      rebuild = new SessionRebuild(this.bridge, this.sessionStore, chatId, () => this.runtimeStates.get(chatId))
    }
    if (msg.type === 'permission_requests_snapshot' && msg.turnActive === false) {
      await this.finishReplyTurn(chatId)
    }
    // Rejecting another input during startup must not tear down the live response.
    if (msg.type === 'error' && msg.replyAnchor !== undefined) {
      await replyAnchor.run(msg.replyAnchor, () => this.handleServerError(chatId, msg, rebuild))
      return
    }
    const anchor = this.activeTurns.get(chatId)?.anchor
    if (msg.type === 'message_complete') {
      this.activeTurns.delete(chatId)
      this.imageWatchers.delete(chatId)
    }
    await replyAnchor.run(anchor, () => this.routeServerMessage(chatId, msg, rebuild))
  }

  private async bindReplyTurn(chatId: string, msg: ServerMessage): Promise<void> {
    const active = this.activeTurns.get(chatId)
    const ids: string[] = msg.type === 'user_message_replay'
      ? (msg.messageUuid ? [msg.messageUuid] : []) : msg.messageUuids
    // Merged turns replay each member, but the final input owns the reply.
    if (active && msg.type === 'user_message_replay' && active.ids.includes(msg.messageUuid)) return
    if (active && msg.type === 'input_turn_snapshot' && ids.length > 0 &&
        ids.length === active.ids.length && ids.every((id, i) => id === active.ids[i])) return
    const owner = this.bridge.getSessionSignal(chatId)
    await this.finishReplyTurn(chatId)
    if (owner?.aborted || this.bridge.getSessionSignal(chatId) !== owner) return
    const anchors = this.committedAnchors.get(chatId)
    if (ids.length) this.activeTurns.set(chatId, { ids, anchor: anchors?.get(ids[ids.length - 1]!) })
    for (const id of ids) anchors?.delete(id)
    if (!anchors?.size) this.committedAnchors.delete(chatId)
  }

  private async finishReplyTurn(chatId: string): Promise<void> {
    const anchor = this.activeTurns.get(chatId)?.anchor
    this.activeTurns.delete(chatId)
    this.imageWatchers.delete(chatId)
    await replyAnchor.run(anchor, () => this.finishResponse(chatId))
  }

  private async routeServerMessage(chatId: string, msg: ServerMessage, rebuild?: SessionRebuild): Promise<void> {
    const runtime = this.getRuntimeState(chatId)
    const settled: string[] = []
    if (syncImPermissionState(chatId, msg, runtime, this.pendingPermissions, {
      submittingPermissions: this.submittingPermissions,
      requestSyncState: (id) => this.bridge.requestSyncState(id),
      onSettled: (id) => {
        const notices = this.permissionNotices.get(chatId)
        notices?.delete(id)
        if (!notices?.size) this.permissionNotices.delete(chatId)
        settled.push(id)
      },
    })) {
      if (msg.type === 'permission_requests_snapshot' && runtime.state === 'idle') this.port.setBusy?.(chatId, false)
      if (msg.type === 'error') await this.port.sendNotice(chatId, msg.message)
      for (const id of settled) await this.port.sendNotice(chatId, `权限请求 ${id} 已不再等待确认。`)
      return
    }

    switch (msg.type) {
      case 'connected':
        break

      case 'status':
        runtime.state = msg.state
        runtime.verb = typeof msg.verb === 'string' ? msg.verb : undefined
        if (msg.state === 'thinking' || msg.state === 'tool_executing') {
          this.port.setBusy?.(chatId, true)
        } else if (msg.state === 'idle') {
          this.port.setBusy?.(chatId, false)
        }
        break

      case 'content_start':
        if (msg.blockType === 'text') {
          runtime.state = 'streaming'
        } else if (msg.blockType === 'tool_use') {
          runtime.state = 'tool_executing'
          runtime.verb = typeof msg.toolName === 'string' ? msg.toolName : runtime.verb
          this.port.setBusy?.(chatId, true)
        }
        break

      case 'content_delta':
        if (typeof msg.text === 'string' && msg.text) {
          this.getBuffer(chatId).append(msg.text)
          if (this.port.sendImage) {
            for (const pending of this.getImageWatcher(chatId).feed(msg.text)) {
              void adapterMigrationLifecycle.track(this.dispatchOutboundImage(chatId, pending))
            }
          }
        }
        break

      case 'tool_use_complete':
        runtime.state = 'tool_executing'
        runtime.verb = typeof msg.toolName === 'string' ? msg.toolName : runtime.verb
        this.port.setBusy?.(chatId, true)
        break

      case 'tool_result':
        runtime.state = 'thinking'
        runtime.verb = undefined
        this.port.setBusy?.(chatId, true)
        break

      case 'permission_request': {
        let pending = this.pendingPermissions.get(chatId)
        if (!pending) {
          pending = new Set()
          this.pendingPermissions.set(chatId, pending)
        }
        const notices = this.permissionNotices.get(chatId) ?? new Map<string, { retryable: boolean }>()
        if (notices.get(msg.requestId)?.retryable === false) break
        if (this.submittingPermissions.get(chatId)?.has(msg.requestId)) break
        // Claim before awaiting the stream. A late failure can only affect its own attempt.
        const attempt = { retryable: false }
        notices.set(msg.requestId, attempt)
        this.permissionNotices.set(chatId, notices)
        pending.add(msg.requestId)
        runtime.pendingPermissionCount = pending.size
        runtime.state = 'permission_pending'
        this.port.setBusy?.(chatId, false)
        await this.finishResponse(chatId)
        if (this.permissionNotices.get(chatId)?.get(msg.requestId) !== attempt || !this.ownsChatBinding(chatId)) break
        try {
          await this.port.sendNotice(
            chatId,
            `${formatPermissionRequest(msg.toolName, msg.input, msg.requestId)}\n\n${formatPermissionInstructions(msg.requestId)}`,
          )
        } catch (error) {
          attempt.retryable = error instanceof NoticeNotDeliveredError
          throw error
        }
        break
      }

      case 'message_complete':
        runtime.state = 'idle'
        runtime.verb = undefined
        this.port.setBusy?.(chatId, false)
        await this.finishResponse(chatId)
        break

      case 'error': {
        if (isRuntimeGuideRejection(msg)) {
          await this.port.sendNotice(chatId, `错误: ${msg.message}`)
          break
        }
        runtime.state = 'idle'
        runtime.verb = undefined
        this.port.setBusy?.(chatId, false)
        this.buffers.get(chatId)?.reset()
        this.buffers.delete(chatId)
        await this.finishResponse(chatId, { discardBuffer: true })
        await this.handleServerError(chatId, msg, rebuild)
        break
      }

      case 'system_notification':
        if (msg.subtype === 'init' && msg.data && typeof msg.data === 'object') {
          const model = (msg.data as Record<string, unknown>).model
          if (typeof model === 'string' && model.trim()) runtime.model = model
        }
        break
    }
  }

  private async handleServerError(chatId: string, msg: ServerMessage, rebuild?: SessionRebuild): Promise<void> {
    // A session created under a different provider carries thinking blocks the
    // current one cannot verify. Rebuilding is the only recovery, and doing it
    // silently is better than telling the user to run /new themselves.
    if (rebuild) {
      if (!rebuild.isCurrent()) return
      const workDir = rebuild.workDir
      if (workDir) {
        await this.port.sendNotice(chatId, '会话上下文已失效，正在自动重建...')
        if (!rebuild.deleteIfCurrent()) return
        this.clearTransientChatState(chatId)
        this.bridge.resetSession(chatId)
        const ok = await this.createSessionForChat(chatId, workDir, rebuild)
        if (!rebuild.isCurrent()) return
        await this.port.sendNotice(
          chatId,
          ok ? '已重建会话，请重新发送消息。' : '重建会话失败，请发送 /new 手动新建。',
        )
        return
      }
      await this.port.sendNotice(chatId, '会话上下文已失效，请发送 /new 新建会话。')
      return
    }
    await this.port.sendNotice(chatId, `错误: ${msg.message}`)
  }

  private async dispatchOutboundImage(chatId: string, pending: PendingUpload): Promise<void> {
    const send = this.port.sendImage
    if (!send) return
    try {
      const loaded = await loadSafeOutboundImage(pending, this.sessionStore.get(chatId)?.workDir)
      if (loaded.ok !== true) {
        console.warn(`${this.port.logPrefix} Outbound image rejected:`, loaded.reason)
        return
      }
      await send.call(this.port, chatId, {
        buffer: loaded.buffer,
        mime: loaded.mime,
        alt: pending.alt,
      })
    } catch (err) {
      console.error(
        `${this.port.logPrefix} dispatchOutboundImage failed:`,
        err instanceof Error ? err.message : err,
      )
    }
  }

  // ---------- sessions ----------

  async ensureExistingSession(chatId: string): Promise<SessionRestoreResult> {
    return await restoreStoredSessionBinding({
      chatId,
      bridge: this.bridge,
      sessionStore: this.sessionStore,
      httpClient: this.httpClient,
      onServerMessage: (msg) => this.handleServerMessage(chatId, msg),
      logPrefix: this.port.logPrefix,
      clearTransientState: () => this.clearTransientChatState(chatId),
    })
  }

  private async ensureSession(chatId: string): Promise<SessionBinding | false> {
    const result = await this.ensureExistingSession(chatId)
    if (result.status === 'restored') return captureSessionBinding(chatId, this.bridge, this.sessionStore, result)
    if (result.status === 'unavailable') {
      await this.port.sendNotice(chatId, sessionRestoreNotice(result))
      return false
    }

    if (this.defaultWorkDir) {
      return await this.createSessionForChat(chatId, this.defaultWorkDir)
    }
    await this.showProjectPicker(chatId)
    return false
  }

  private createSessionForChat(chatId: string, workDir: string, rebuild?: SessionRebuild, expected: SessionEntry | null = null) {
    return createBoundSession({
      bridge: this.bridge, sessionStore: this.sessionStore, httpClient: this.httpClient,
      onServerMessage: (id, message) => this.handleServerMessage(id, message),
      clearTransientState: id => {
        this.clearTransientChatState(id)
        if (!rebuild) this.runtimeStates.delete(id)
      },
      notify: text => this.port.sendNotice(chatId, text),
    }, chatId, workDir, expected, rebuild)
  }

  async showProjectPicker(chatId: string): Promise<void> {
    this.sessionSelection.clear(chatId)
    try {
      const scope = await this.pendingProjectSelection.list(chatId)
      await this.port.sendNotice(chatId, formatProjectPicker(scope, this.defaultWorkDir))
    } catch (err) {
      await this.port.sendNotice(
        chatId,
        `无法获取项目列表: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  async startNewSession(chatId: string, query?: string): Promise<void> {
    this.sessionSelection.clear(chatId)
    const expected = SessionRebuild.beforeSelection(this.sessionStore, chatId, this.bridge, this.runtimeStates.get(chatId))
    const project = query
      ? await this.pendingProjectSelection.select(chatId, query, text => this.port.sendNotice(chatId, text))
      : null
    if (query && !project) return

    this.pendingProjectSelection.delete(chatId)

    const workDir = project?.realPath ?? this.defaultWorkDir
    if (!workDir) return this.showProjectPicker(chatId)
    if (await this.createSessionForChat(chatId, workDir, undefined, expected())) {
      const message = project
        ? `已新建会话：${project.projectName}${project.branch ? ` (${project.branch})` : ''}`
        : '已新建会话，可以开始对话了。'
      await this.port.sendNotice(chatId, message)
    }
  }

  async buildStatusText(chatId: string): Promise<string> {
    const result = await this.ensureExistingSession(chatId)
    if (result.status !== 'restored') return sessionRestoreNotice(result)
    const stored = result.session

    const runtime = this.getRuntimeState(chatId)
    let projectName = path.basename(stored.workDir) || stored.workDir
    let branch: string | null = null

    try {
      const gitInfo = await this.httpClient.getGitInfo(stored.sessionId)
      projectName = gitInfo.repoName || path.basename(gitInfo.workDir) || projectName
      branch = gitInfo.branch
    } catch {
      // Status stays best-effort; a git lookup failure must not hide the rest.
    }

    let taskCounts:
      | { total: number; pending: number; inProgress: number; completed: number }
      | undefined
    try {
      const tasks = await this.httpClient.getTasksForSession(stored.sessionId)
      if (tasks.length > 0) {
        taskCounts = {
          total: tasks.length,
          pending: tasks.filter((task) => task.status === 'pending').length,
          inProgress: tasks.filter((task) => task.status === 'in_progress').length,
          completed: tasks.filter((task) => task.status === 'completed').length,
        }
      }
    } catch {
      // Same: task counts are a nicety, not a precondition.
    }

    return formatImStatus({
      sessionId: stored.sessionId,
      projectName,
      branch,
      model: runtime.model,
      state: runtime.state,
      verb: runtime.verb,
      pendingPermissionCount: runtime.pendingPermissionCount,
      taskCounts,
    })
  }

  // ---------- per-chat state ----------

  getRuntimeState(chatId: string): ChatRuntimeState {
    let state = this.runtimeStates.get(chatId)
    if (!state) {
      state = { state: 'idle', pendingPermissionCount: 0 }
      this.runtimeStates.set(chatId, state)
    }
    return state
  }

  clearTransientChatState(chatId: string): void {
    this.committedAnchors.delete(chatId)
    this.activeTurns.delete(chatId)
    this.openingPermissions.delete(chatId)
    this.buffers.get(chatId)?.reset()
    this.buffers.delete(chatId)
    // Abandoning a turn still has to close its presentation. Dropping the
    // reference instead leaves a WeCom bubble stuck mid-generation forever and
    // a QQ StreamSession holding a live timer that can fire into a dead stream.
    // Unflushed buffered text is deliberately not sent — this is an abandon,
    // not a completion — so `finish()` only seals what the user already saw.
    this.closeResponse(chatId)
    this.pendingPermissions.delete(chatId)
    this.permissionNotices.delete(chatId)
    this.submittingPermissions.delete(chatId)
    this.imageWatchers.delete(chatId)
    this.port.setBusy?.(chatId, false)
    this.port.clearChat?.(chatId)
    const runtime = this.getRuntimeState(chatId)
    runtime.state = 'idle'
    runtime.verb = undefined
    runtime.pendingPermissionCount = 0
  }

  private getBuffer(chatId: string): MessageBuffer {
    let buffer = this.buffers.get(chatId)
    if (!buffer) {
      buffer = new MessageBuffer(
        async (text) => {
          if (!text) return
          await this.getResponse(chatId).append(text)
        },
        this.flushIntervalMs,
        this.flushCharThreshold,
      )
      this.buffers.set(chatId, buffer)
    }
    return buffer
  }

  private getResponse(chatId: string): ResponseStream {
    let response = this.responses.get(chatId)
    if (!response) {
      response = this.port.createResponse(chatId)
      this.responses.set(chatId, response)
    }
    return response
  }

  private getImageWatcher(chatId: string): ImageBlockWatcher {
    let watcher = this.imageWatchers.get(chatId)
    if (!watcher) {
      watcher = new ImageBlockWatcher()
      this.imageWatchers.set(chatId, watcher)
    }
    return watcher
  }

  /** Flush what is buffered and close the turn's presentation, if any. */
  private async finishResponse(
    chatId: string,
    options: { discardBuffer?: boolean } = {},
  ): Promise<void> {
    if (options.discardBuffer) {
      this.buffers.get(chatId)?.reset()
    } else {
      await this.buffers.get(chatId)?.complete()
    }
    this.buffers.delete(chatId)

    await this.closeResponse(chatId)
  }

  /**
   * Close the turn's presentation exactly once, if one is open.
   *
   * Returns a promise so `finishResponse` can await it, but callers on the
   * synchronous teardown path may ignore it: the failure mode we care about is
   * a stream that is never closed at all, not one closed a tick late.
   */
  private closeResponse(chatId: string): Promise<void> {
    const response = this.responses.get(chatId)
    if (!response) return Promise.resolve()
    this.responses.delete(chatId)
    return Promise.resolve()
      .then(() => response.finish())
      .catch((err) => {
        console.error(
          `${this.port.logPrefix} Failed to finish response:`,
          err instanceof Error ? err.message : err,
        )
      })
  }

  private async notifySafely(chatId: string, text: string): Promise<void> {
    try {
      await this.port.sendNotice(chatId, text)
    } catch (err) {
      console.error(
        `${this.port.logPrefix} Failed to deliver notice:`,
        err instanceof Error ? err.message : err,
      )
    }
  }
}
