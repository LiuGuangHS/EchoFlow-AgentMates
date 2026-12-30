import { reportChannelState } from '../common/channel-state.js'
import { ProjectPicker, formatProjectPicker } from '../common/project-selection-router.js'
import { adapterMigrationLifecycle, registerAdapterShutdown } from '../common/migration-lifecycle.js'
/**
 * Telegram Adapter for EchoFlow AgentMates Desktop
 *
 * 基于 grammY 的轻量 Telegram Bot，直连服务端 /ws/:sessionId。
 * 启动：TELEGRAM_BOT_TOKEN=xxx bun run telegram/index.ts
 */

import { AbortController as GrammyController, type AbortSignal as GrammySignal } from 'abort-controller'
import { Bot, InlineKeyboard, type Context } from 'grammy'
import * as path from 'node:path'
import { WsBridge, isRuntimeGuideRejection, type ServerMessage } from '../common/ws-bridge.js'
import { prepareStop, SessionRebuild } from '../common/chat-runtime.js'
import { MessageDedup } from '../common/message-dedup.js'
import { loadConfig } from '../common/config.js'
import {
  formatImPrompt,
  formatImStatus,
  formatPermissionRequest,
} from '../common/format.js'
import { withDeadline } from '../common/transport.js'
import { TelegramStreamDelivery } from './stream-delivery.js'
import {
  formatPermissionInstructions,
  parsePermitCallbackData,
  type PermissionDecision,
} from '../common/permission.js'
import { SessionStore } from '../common/session-store.js'
import { createAdapterClient } from '../common/adapter-client.js'
import {
  captureSessionBinding, checkSessionBinding, connectCreatedSession, matchesSocketBinding,
  restoreStoredSessionBinding, sessionCommandNotice, sessionRestoreNotice,
  type SessionBinding, type SessionRestoreResult,
} from '../common/session-recovery.js'
import { SessionSelectionController } from '../common/session-selection.js'
import {
  captureImPermissionCommands,
  formatImPermissionSubmissionNotice,
  submitImPermissionDecision,
  syncImPermissionState,
} from '../common/permission-sync.js'
import { isAllowedUser, tryPair } from '../common/pairing.js'
import { PAIRING_REQUIRED, PAIRING_SUCCESS } from '../common/pairing-notice.js'
import { TelegramMediaService } from './media.js'
import { AttachmentStore } from '../common/attachment/attachment-store.js'
import { checkAttachmentLimit } from '../common/attachment/attachment-limits.js'
import type { AttachmentRef } from '../common/ws-bridge.js'
import { ImageBlockWatcher } from '../common/attachment/image-block-watcher.js'
import type { PendingUpload } from '../common/attachment/attachment-types.js'
import { sendSafeOutboundImage } from '../common/attachment/outbound-image.js'
import { syncTelegramBotCommands } from './menu.js'
import { createTelegramRuntimeCommandController, ensureAuthorizedTelegramPrivateChat, registerAuthorizedTelegramCommand, registerTelegramExtendedCommands, registerTelegramSessionCommands, shouldProcessTelegramMessage, tryHandleTelegramSelectionCallback, tryHandleTelegramSessionInput } from './commands.js'

// ---------- init ----------

const config = loadConfig()
if (!config.telegram.botToken) {
  console.error('[Telegram] Missing TELEGRAM_BOT_TOKEN. Set env or ~/.claude/adapters.json')
  process.exit(1)
}

// grammY's Node client uses abort-controller, while transport deadlines use native signals.
async function withGrammySignal<T>(
  signal: AbortSignal | undefined,
  request: (signal: GrammySignal) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted()
  const controller = new GrammyController()
  const abort = () => controller.abort()
  signal?.addEventListener('abort', abort, { once: true })
  try {
    return await request(controller.signal)
  } finally {
    signal?.removeEventListener('abort', abort)
  }
}

type TelegramContext = Context & {
  queuedStop?: ReturnType<typeof prepareStop>
  permissionCommands?: ReturnType<typeof captureImPermissionCommands>
}
type TelegramPermissionPrompt = { messageId?: number }
export const bot = new Bot<TelegramContext>(config.telegram.botToken)
bot.use((_ctx, next) => adapterMigrationLifecycle.isQuiescing ? Promise.resolve() : adapterMigrationLifecycle.track(next()))
const bridge = new WsBridge(config.serverUrl, 'tg', undefined, { onDisconnect: discardReply })
const streamDelivery = new TelegramStreamDelivery({
  sendMessage: (chatId, text, options, signal) =>
    withGrammySignal(signal, sdkSignal => bot.api.sendMessage(chatId, text, options, sdkSignal)),
  editMessageText: (chatId, messageId, text, options, signal) =>
    withGrammySignal(signal, sdkSignal => bot.api.editMessageText(chatId, messageId, text, options, sdkSignal)),
}, {
  discardPlaceholder: (chatId, messageId) => {
    void adapterMigrationLifecycle.track(withDeadline(
      'Telegram placeholder cleanup',
      signal => withGrammySignal(signal, sdkSignal => bot.api.deleteMessage(chatId, messageId, sdkSignal)),
      { timeoutMs: 5_000 },
    ).catch(() => {}))
  },
})
const dedup = new MessageDedup()
const sessionStore = new SessionStore(undefined, {
  platform: 'telegram',
  get accountId() {
    if (!bot.isInited()) return
    const id = bot.botInfo.id
    return Number.isSafeInteger(id) && id > 0 ? String(id) : undefined
  },
})
const { httpClient, defaultWorkDir, enqueue } = createAdapterClient(config, config.telegram)
bot.use((ctx, next) => {
  if (!ctx.from || ctx.chat?.type !== 'private' || !isAllowedUser('telegram', ctx.from.id)) return next()
  const identity = ctx.callbackQuery?.id ? `callback:${ctx.callbackQuery.id}` : `message:${ctx.chat.id}:${ctx.message?.message_id}`
  if (!dedup.tryRecord(`telegram:power:${identity}`)) return Promise.resolve()
  const chatId = String(ctx.chat.id)
  // The command handler runs inside this update's queue slot, after the lease.
  if (ctx.hasCommand('stop')) ctx.queuedStop = prepareStop(bridge, sessionStore, chatId)
  if (ctx.message?.text) ctx.permissionCommands = captureImPermissionCommands(pendingPermissions.get(chatId))
  return enqueue(chatId, async () => { await next() }, (_, message) => ctx.reply(message))
})
const attachmentStore = new AttachmentStore()
const media = new TelegramMediaService(bot, attachmentStore)

// Track chats waiting for project selection
const pendingProjectSelection = new ProjectPicker(httpClient)
const runtimeStates = new Map<string, ChatRuntimeState>()
const pendingPermissions = new Map<string, Set<string>>()
const promptedPermissions = new Map<string, Map<string, TelegramPermissionPrompt>>()
const submittingPermissions = new Map<string, Set<string>>()
/** Per-chat outbound image watcher for Agent-produced markdown images. */
const tgImageWatchers = new Map<string, ImageBlockWatcher>()

function getTgWatcher(chatId: string): ImageBlockWatcher {
  let w = tgImageWatchers.get(chatId)
  if (!w) {
    w = new ImageBlockWatcher()
    tgImageWatchers.set(chatId, w)
  }
  return w
}

type ChatRuntimeState = {
  state: 'idle' | 'thinking' | 'streaming' | 'tool_executing' | 'permission_pending'
  stopping?: boolean
  verb?: string
  model?: string
  pendingPermissionCount: number
}

const isChatBusy = (chatId: string) => getRuntimeState(chatId).state !== 'idle'
  || Boolean(pendingPermissions.get(chatId)?.size)
  || streamDelivery.isCompleting(chatId)
const commandController = createTelegramRuntimeCommandController({
  botApi: bot.api, httpClient, defaultWorkDir, bridge, sessionStore,
  ensureExistingSession, clearTransientChatState,
  clearOtherSelections: (chatId) => {
    pendingProjectSelection.delete(chatId)
    sessionSelection.clear(chatId)
  },
  isBusy: isChatBusy,
  isAllowedUser: (userId) => isAllowedUser('telegram', userId),
  handleServerMessage: (chatId, msg) => handleServerMessage(chatId, msg as ServerMessage),
  setRuntimeModel: (chatId, modelId) => { getRuntimeState(chatId).model = modelId },
  setRuntimeBusy: markReplyStarted,
})
const sessionSelection = new SessionSelectionController({
  httpClient, bridge, sessionStore,
  sendNotice: async (chatId, text) => { await bot.api.sendMessage(Number(chatId), text) },
  onServerMessage: handleServerMessage,
  clearTransientState: clearTransientChatState,
  clearProjectSelection: (chatId) => {
    pendingProjectSelection.delete(chatId)
    commandController.clearPendingSelections(chatId)
  },
  isBusy: isChatBusy,
})

// ---------- helpers ----------

function getRuntimeState(chatId: string): ChatRuntimeState {
  let state = runtimeStates.get(chatId)
  if (!state) {
    state = { state: 'idle', pendingPermissionCount: 0 }
    runtimeStates.set(chatId, state)
  }
  return state
}

function markReplyStarted(chatId: string): void {
  const runtime = getRuntimeState(chatId)
  runtime.stopping = false
  runtime.state = 'thinking'
}

function discardReply(chatId: string): void {
  streamDelivery.clear(chatId)
  tgImageWatchers.delete(chatId)
}

function clearTransientChatState(chatId: string): void {
  discardReply(chatId)
  const runtime = getRuntimeState(chatId)
  runtime.stopping = false
  runtime.state = 'idle'
  runtime.verb = undefined
  runtime.pendingPermissionCount = 0
  pendingPermissions.delete(chatId)
  promptedPermissions.delete(chatId)
  submittingPermissions.delete(chatId)
}

async function handlePermissionDecision(chatId: string, decision: PermissionDecision): Promise<void> {
  const socket = bridge.getSessionSignal(chatId)
  const pending = socket && (socket.aborted || !matchesSocketBinding(socket, sessionStore.get(chatId)))
    ? undefined : pendingPermissions.get(chatId)
  const result = submitImPermissionDecision(chatId, decision, pending, submittingPermissions, bridge)
  await bot.api.sendMessage(Number(chatId), formatImPermissionSubmissionNotice(result, decision.requestId))
}

async function ensureExistingSession(chatId: string): Promise<SessionRestoreResult> {
  return await restoreStoredSessionBinding({
    chatId,
    bridge,
    sessionStore,
    httpClient,
    onServerMessage: (msg) => handleServerMessage(chatId, msg),
    logPrefix: '[Telegram]',
    clearTransientState: () => clearTransientChatState(chatId),
  })
}

async function buildStatusText(chatId: string): Promise<string> {
  const result = await ensureExistingSession(chatId)
  if (result.status !== 'restored') return sessionRestoreNotice(result)
  const stored = result.session

  const runtime = getRuntimeState(chatId)
  let projectName = path.basename(stored.workDir) || stored.workDir
  let branch: string | null = null

  try {
    const gitInfo = await httpClient.getGitInfo(stored.sessionId)
    projectName = gitInfo.repoName || path.basename(gitInfo.workDir) || projectName
    branch = gitInfo.branch
  } catch {
    // Ignore git lookup failures and fall back to stored workDir
  }

  let taskCounts:
    | {
        total: number
        pending: number
        inProgress: number
        completed: number
      }
    | undefined

  try {
    const tasks = await httpClient.getTasksForSession(stored.sessionId)
    if (tasks.length > 0) {
      taskCounts = {
        total: tasks.length,
        pending: tasks.filter((task) => task.status === 'pending').length,
        inProgress: tasks.filter((task) => task.status === 'in_progress').length,
        completed: tasks.filter((task) => task.status === 'completed').length,
      }
    }
  } catch {
    // Ignore task lookup failures in IM status summary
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

// ---------- session management ----------

async function ensureSession(chatId: string): Promise<SessionBinding | false> {
  const result = await ensureExistingSession(chatId)
  if (result.status === 'restored') return captureSessionBinding(chatId, bridge, sessionStore, result)
  if (result.status === 'unavailable') {
    await bot.api.sendMessage(Number(chatId), sessionRestoreNotice(result))
    return false
  }

  const workDir = defaultWorkDir
  if (workDir) {
    return await createSessionForChat(chatId, workDir)
  }

  await showProjectPicker(chatId)
  return false
}

async function createSessionForChat(chatId: string, workDir: string, rebuild?: SessionRebuild): Promise<SessionBinding | false> {
  const numericChatId = Number(chatId)
  try {
    const previous = checkSessionBinding(chatId, sessionStore, null)
    // Always tear down any stale WS connection before creating a new session.
    // Without this, bridge.connectSession() below would short-circuit when an
    // old OPEN connection still exists, leaving messages routed to the old session.
    bridge.resetSession(chatId)
    rebuild?.expectBinding(null)
    const sessionId = await httpClient.createSession(workDir)
    if (rebuild && !rebuild.isCurrent()) return false
    const target = connectCreatedSession(
      chatId, bridge, sessionStore, previous, { sessionId, workDir }, msg => handleServerMessage(chatId, msg),
    )
    rebuild?.expectBinding(target.session)
    const opened = await bridge.waitForOpen(chatId)
    if (rebuild && !rebuild.isCurrent()) return false
    if (!opened) {
      await bot.api.sendMessage(numericChatId, '⚠️ 连接服务器超时，请重试。')
      return false
    }
    target.assertReady()
    return target
  } catch (err) {
    if (rebuild && !rebuild.isCurrent()) return false
    await bot.api.sendMessage(numericChatId,
      `❌ 无法创建会话: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

async function showProjectPicker(chatId: string): Promise<void> {
  sessionSelection.clear(chatId)
  commandController.clearPendingSelections(chatId)
  pendingProjectSelection.delete(chatId)
  const numericChatId = Number(chatId)
  try {
    const scope = await pendingProjectSelection.list(chatId)
    await bot.api.sendMessage(numericChatId, formatProjectPicker(scope, defaultWorkDir))
  } catch (err) {
    await bot.api.sendMessage(numericChatId,
      `❌ 无法获取项目列表: ${err instanceof Error ? err.message : String(err)}`)
  }
}

// ---------- outbound media dispatch ----------

/** Upload a PendingUpload found in streaming output and send it via
 *  bot.api.sendPhoto as an independent message. Runs fire-and-forget
 *  from the stream handler so streaming text isn't blocked. */
async function dispatchOutboundMedia(chatId: string, pending: PendingUpload): Promise<void> {
  const numericChatId = Number(chatId)
  try {
    const loaded = await sendSafeOutboundImage(pending, sessionStore.get(chatId)?.workDir, (buffer) => media.sendPhoto(numericChatId, buffer, pending.alt))
    if (loaded.ok !== true) console.warn('[Telegram] Outbound image rejected:', loaded.reason)
  } catch (err) {
    console.error(
      '[Telegram] dispatchOutboundMedia failed:',
      err instanceof Error ? err.message : err,
    )
  }
}

// ---------- server message handler ----------

async function handleServerMessage(chatId: string, msg: ServerMessage): Promise<void> {
  const socket = bridge.getSessionSignal(chatId)
  if (socket && (socket.aborted || !matchesSocketBinding(socket, sessionStore.get(chatId)))) return
  const numericChatId = Number(chatId)
  const runtime = getRuntimeState(chatId)

  const settled: string[] = []
  if (syncImPermissionState(chatId, msg, runtime, pendingPermissions, {
    submittingPermissions,
    requestSyncState: (id) => bridge.requestSyncState(id),
    onSettled: (id) => {
      promptedPermissions.get(chatId)?.delete(id)
      if (!promptedPermissions.get(chatId)?.size) promptedPermissions.delete(chatId)
      settled.push(id)
    },
  })) {
    if (msg.type === 'permission_requests_snapshot' && msg.turnActive === false) runtime.stopping = false
    if (msg.type === 'error') await bot.api.sendMessage(numericChatId, msg.message)
    for (const id of settled) await bot.api.sendMessage(numericChatId, `权限请求 ${id} 已不再等待确认。`)
    return
  }
  switch (msg.type) {
    case 'input_turn_start':
      runtime.stopping = false
      break

    case 'status':
      runtime.state = msg.state
      runtime.verb = typeof msg.verb === 'string' ? msg.verb : undefined
      if (msg.state === 'idle') {
        runtime.stopping = false
        discardReply(chatId)
      } else if (msg.state === 'thinking' && !runtime.stopping && !streamDelivery.hasState(chatId)) {
        await streamDelivery.ensurePlaceholder(chatId, '💭 思考中...')
      }
      break

    case 'content_start':
      if (runtime.stopping) break
      if (msg.blockType === 'text') {
        await streamDelivery.handleEvent(chatId, { type: 'content_start', blockType: msg.blockType })
      } else if (msg.blockType === 'tool_use') {
        // Finalize current text placeholder before tool calls,
        // so text after tools gets a fresh message
        await streamDelivery.complete(chatId, { discardOnFailure: true })
      }
      break

    case 'content_delta':
      if (msg.text && !runtime.stopping) {
        const watcher = getTgWatcher(chatId)
        await streamDelivery.handleEvent(chatId, { type: 'content_delta', text: msg.text })
        if (tgImageWatchers.get(chatId) !== watcher) break
        const newUploads = watcher.feed(msg.text)
        for (const pending of newUploads) {
          void dispatchOutboundMedia(chatId, pending)
        }
      }
      break

    case 'thinking':
      if (!runtime.stopping) await streamDelivery.updateThinking(chatId, msg.text)
      break

    case 'tool_use_complete':
      // Tool details are noise for IM users; visible in Desktop if needed.
      break

    case 'tool_result':
      // Tool errors are handled internally by the AI (retries etc.)
      // No need to notify the user for every failed attempt.
      break

    case 'permission_request': {
      const pending = pendingPermissions.get(chatId) ?? new Set<string>()
      const prompted = promptedPermissions.get(chatId) ?? new Map<string, TelegramPermissionPrompt>()
      if (prompted.has(msg.requestId) || submittingPermissions.get(chatId)?.has(msg.requestId)) break
      const prompt: TelegramPermissionPrompt = {}
      prompted.set(msg.requestId, prompt)
      promptedPermissions.set(chatId, prompted)
      pending.add(msg.requestId)
      pendingPermissions.set(chatId, pending)
      runtime.pendingPermissionCount = pending.size
      runtime.state = 'permission_pending'
      const text = `${formatPermissionRequest(msg.toolName, msg.input, msg.requestId)}\n\n${formatPermissionInstructions(msg.requestId)}`
      // Telegram limits callback_data to 64 bytes. Scoped runtime IDs also
      // contain the callback separator, so keep the full ID in text replies.
      if (msg.requestId.includes(':') || Buffer.byteLength(`permit:${msg.requestId}:always`) > 64) {
        await bot.api.sendMessage(numericChatId, text)
        break
      }
      const keyboard = new InlineKeyboard()
        .text('✅ 允许', `permit:${msg.requestId}:yes`)
        .text('♾️ 永久允许', `permit:${msg.requestId}:always`)
        .row()
        .text('❌ 拒绝', `permit:${msg.requestId}:no`)
      // onSettled drops this prompt on replacement. A late send can only update its own card.
      const sent = await bot.api.sendMessage(numericChatId, text, { reply_markup: keyboard })
      prompt.messageId = sent.message_id
      break
    }

    case 'message_complete':
      runtime.state = 'idle'
      runtime.verb = undefined
      runtime.stopping = false
      tgImageWatchers.delete(chatId)
      await streamDelivery.complete(chatId, { discardOnFailure: true })
      break

    case 'error':
      if (isRuntimeGuideRejection(msg)) {
        await bot.api.sendMessage(numericChatId, `❌ ${msg.message}`)
        break
      }
      runtime.state = 'idle'
      runtime.verb = undefined
      runtime.stopping = false
      discardReply(chatId)
      // Auto-recover from stale thinking block signatures by creating a fresh session.
      // This happens when the API key or provider changed since the session was created.
      if (msg.message && /Invalid.*signature.*thinking/i.test(msg.message)) {
        const rebuild = new SessionRebuild(bridge, sessionStore, chatId, () => runtimeStates.get(chatId))
        if (!rebuild.isCurrent()) return
        const workDir = rebuild.workDir
        if (workDir) {
          await bot.api.sendMessage(numericChatId, '⚠️ 会话上下文已失效，正在自动重建...')
          if (!rebuild.deleteIfCurrent()) return
          clearTransientChatState(chatId)
          bridge.resetSession(chatId)
          const ok = await createSessionForChat(chatId, workDir, rebuild)
          if (!rebuild.isCurrent()) return
          if (ok) {
            await bot.api.sendMessage(numericChatId, '✅ 已重建会话，请重新发送消息。')
          } else {
            await bot.api.sendMessage(numericChatId, '❌ 重建会话失败，请发送 /new 手动新建。')
          }
        } else {
          await bot.api.sendMessage(numericChatId, '⚠️ 会话上下文已失效，请发送 /new 新建会话。')
        }
      } else {
        await bot.api.sendMessage(numericChatId, `❌ ${msg.message}`)
      }
      break

    case 'system_notification':
      if (msg.subtype === 'init' && msg.data && typeof msg.data === 'object') {
        const model = (msg.data as Record<string, unknown>).model
        if (typeof model === 'string' && model.trim()) {
          runtime.model = model
        }
      }
      break
  }
}

// ---------- bot handlers ----------

registerTelegramExtendedCommands(bot, commandController)
registerTelegramSessionCommands(bot, (ctx, text) => routeUserMessage(ctx as Context, text, []))

/** Reset session state and start a new session for chatId.
 *  If `query` is provided, match a project by index or name;
 *  otherwise use the configured/default work directory. */
async function startNewSession(chatId: string, query?: string): Promise<void> {
  const numericChatId = Number(chatId)
  const expected = SessionRebuild.beforeSelection(sessionStore, chatId, runtimeStates.get(chatId))
  const project = query
    ? await pendingProjectSelection.select(chatId, query, text => bot.api.sendMessage(numericChatId, text))
    : null
  if (query && !project) return

  sessionStore.delete(chatId, expected())
  bridge.resetSession(chatId)
  clearTransientChatState(chatId)
  pendingProjectSelection.delete(chatId)
  sessionSelection.clear(chatId)
  commandController.clearPendingSelections(chatId)
  runtimeStates.delete(chatId)

  const workDir = project?.realPath ?? defaultWorkDir
  if (!workDir) return showProjectPicker(chatId)
  if (await createSessionForChat(chatId, workDir)) {
    const message = project
      ? `✅ 已新建会话：${project.projectName}${project.branch ? ` (${project.branch})` : ''}`
      : '✅ 已新建会话，可以开始对话了。'
    await bot.api.sendMessage(numericChatId, message)
  }
}

const isAuthorizedTelegramUser = (userId: number) => isAllowedUser('telegram', userId)

// Return the command promise to the middleware so a cold restore keeps its queue slot and lease.
bot.command('stop', async ctx => {
  if (!await ensureAuthorizedTelegramPrivateChat(ctx, isAuthorizedTelegramUser) || !ctx.queuedStop || !ctx.from) return
  const chatId = String(ctx.chat.id)
  const { sent, notice } = await ctx.queuedStop(ensureExistingSession, 'telegram', ctx.from.id)
  if (sent) {
    getRuntimeState(chatId).stopping = true
    discardReply(chatId)
  }
  await ctx.reply(sent ? `⏹ ${notice}` : notice)
})

registerAuthorizedTelegramCommand(bot, 'status', isAuthorizedTelegramUser, async (ctx) => {
  const chatId = String(ctx.chat!.id)
  await ctx.reply(await buildStatusText(chatId))
})

registerAuthorizedTelegramCommand(bot, 'clear', isAuthorizedTelegramUser, (ctx) => {
  const chatId = String(ctx.chat!.id)
  return adapterMigrationLifecycle.track((async () => {
    const result = await ensureExistingSession(chatId)
    if (!ctx.from || !isAuthorizedTelegramUser(ctx.from.id)) return
    const notice = sessionCommandNotice(chatId, bridge, sessionStore, result)
    if (notice) {
      await ctx.reply(notice)
      return
    }
    clearTransientChatState(chatId)
    const sent = bridge.sendUserMessage(chatId, '/clear')
    if (!sent) {
      await ctx.reply('⚠️ 无法发送 /clear，请先发送 /new 重新连接会话。')
      return
    }
    getRuntimeState(chatId).state = 'thinking'
    await ctx.reply('🧹 已清空当前会话上下文。')
  })())
})

for (const command of ['allow', 'always', 'allow-always', 'deny'] as const) {
  bot.command(command, async (ctx) => {
    await routeUserMessage(ctx, `/${command}${ctx.match ? ` ${ctx.match}` : ''}`, [])
  })
}

/** Shared per-user-message pipeline: dedup, pairing check, project-pick
 *  routing, enqueue, ensureSession, sendUserMessage with attachments.
 *  Caller has already extracted text and attachments from the context. */
async function routeUserMessage(
  ctx: TelegramContext,
  text: string,
  attachments: AttachmentRef[],
  loadAttachments?: () => Promise<AttachmentRef[]>,
): Promise<void> {
  if (!ctx.from || ctx.chat?.type !== 'private') return
  const chatId = String(ctx.chat.id)
  if (!shouldProcessTelegramMessage(dedup, chatId, ctx.message?.message_id)) return

  const userId = ctx.from.id
  // A media update remains a caption even if the download fails.
  const hasAttachments = attachments.length > 0 || !!loadAttachments

  if (!isAllowedUser('telegram', userId)) {
    const displayName = [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' ')
    const success = !hasAttachments && tryPair(text.trim(), { userId, displayName }, 'telegram')
    await ctx.reply(success ? `✅ ${PAIRING_SUCCESS}` : `🔒 ${PAIRING_REQUIRED}`)
    return
  }

  await enqueue(chatId, async () => {
    if (!isAuthorizedTelegramUser(userId)) return
    if (loadAttachments) {
      const target = captureSessionBinding(chatId, bridge, sessionStore)
      attachments = await loadAttachments()
      if (!isAuthorizedTelegramUser(userId)) return
      target.assertUnchanged()
    }
    const permissionDecision = !hasAttachments ? ctx.permissionCommands?.(text) : null
    if (permissionDecision) {
      await handlePermissionDecision(chatId, permissionDecision)
      return
    }

    if (await tryHandleTelegramSessionInput(chatId, text, hasAttachments, {
      startNewSession,
      showProjectPicker,
      showResumeProjectPicker: commandController.showResumeProjectPicker,
      handleSessionInput: (id, input) => sessionSelection.handleInput(id, input),
    })) return

    if (!hasAttachments && pendingProjectSelection.has(chatId)) {
      if (text.trim()) await startNewSession(chatId, text.trim())
      return
    }
    const target = await ensureSession(chatId)
    if (!target || !isAuthorizedTelegramUser(userId)) return
    const effective = formatImPrompt(text, hasAttachments, attachments.length)
    if (!effective && attachments.length === 0) return
    target.assertReady()
    const sent = bridge.sendUserMessage(chatId, effective, attachments.length ? attachments : undefined)
    if (!sent) {
      await bot.api.sendMessage(Number(chatId), '⚠️ 消息发送失败，连接可能已断开。请发送 /new 重新开始。')
    } else {
      markReplyStarted(chatId)
    }
  })
}

/** Scan ctx.message for photo/document/video/audio/voice, download
 *  each via TelegramMediaService, apply size/mime limits, and produce
 *  a ready-to-send AttachmentRef[] plus any rejection hints. */
async function collectAttachmentsFromCtx(
  ctx: Context,
): Promise<{ attachments: AttachmentRef[]; rejections: string[] }> {
  const msg = ctx.message
  if (!msg || !ctx.chat) return { attachments: [], rejections: [] }
  const sessionId = sessionStore.get(String(ctx.chat.id))?.sessionId ?? String(ctx.chat.id)
  const attachments: AttachmentRef[] = []
  const rejections: string[] = []

  const runOne = async (
    fileId: string,
    fileName?: string,
    mimeType?: string,
  ): Promise<void> => {
    try {
      const local = await media.downloadFile(fileId, sessionId, { fileName, mimeType })
      const check = checkAttachmentLimit(local.kind, local.size, local.mimeType)
      if (check.ok !== true) {
        rejections.push(check.hint)
        return
      }
      if (local.kind === 'image') {
        attachments.push({
          type: 'image',
          name: local.name,
          data: local.buffer.toString('base64'),
          mimeType: local.mimeType,
        })
      } else {
        attachments.push({
          type: 'file',
          name: local.name,
          path: local.path,
          mimeType: local.mimeType,
        })
      }
    } catch (err) {
      console.error('[Telegram] downloadFile failed:', err)
      rejections.push('📎 附件下载失败,请稍后重试')
    }
  }

  // Photos: grammY exposes an array of sizes, largest last.
  if (msg.photo && msg.photo.length > 0) {
    const largest = msg.photo[msg.photo.length - 1]!
    await runOne(largest.file_id, `photo-${largest.file_unique_id}.jpg`, 'image/jpeg')
  }
  if (msg.document) {
    await runOne(msg.document.file_id, msg.document.file_name, msg.document.mime_type)
  }
  if (msg.video) {
    await runOne(msg.video.file_id, msg.video.file_name, msg.video.mime_type)
  }
  if (msg.audio) {
    await runOne(msg.audio.file_id, msg.audio.file_name, msg.audio.mime_type)
  }
  if (msg.voice) {
    await runOne(
      msg.voice.file_id,
      `voice-${msg.voice.file_unique_id}.ogg`,
      msg.voice.mime_type ?? 'audio/ogg',
    )
  }

  return { attachments, rejections }
}

bot.on('message:text', async (ctx) => {
  await routeUserMessage(ctx, ctx.message.text, [])
})

bot.on(
  ['message:photo', 'message:document', 'message:video', 'message:audio', 'message:voice'],
  async (ctx) => {
    const caption = ctx.message.caption ?? ''
    await routeUserMessage(ctx, caption, [], async () => {
      const { attachments, rejections } = await collectAttachmentsFromCtx(ctx)
      for (const rejection of rejections) await ctx.reply(rejection).catch(() => {})
      return attachments
    })
  },
)

bot.on('callback_query:data', async (ctx) => {
  if (!ctx.from || ctx.chat?.type !== 'private') return
  if (!isAllowedUser('telegram', ctx.from.id)) {
    await ctx.answerCallbackQuery('未授权')
    return
  }
  if (!dedup.tryRecord(`telegram:callback:${ctx.callbackQuery.id}`)) return
  const data = ctx.callbackQuery.data
  const chatId = String(ctx.chat.id)
  await enqueue(chatId, async () => {
    if (await tryHandleTelegramSelectionCallback(data, ctx, commandController)) return

    if (!data.startsWith('permit:')) return

    const decision = parsePermitCallbackData(data)
    if (!decision) return
    const prompt = promptedPermissions.get(chatId)?.get(decision.requestId)
    const socket = bridge.getSessionSignal(chatId)
    if (prompt?.messageId === undefined || prompt.messageId !== ctx.callbackQuery.message?.message_id ||
        socket?.aborted || !matchesSocketBinding(socket, sessionStore.get(chatId))) {
      await ctx.answerCallbackQuery('权限请求已失效').catch(() => {})
      return
    }
    await commandController.handlePermissionCallback(ctx, decision, pendingPermissions, submittingPermissions)
  })
})

// ---------- start ----------

export function stopTelegramAdapter(): void {
  streamDelivery.destroy()
  tgImageWatchers.clear()
  if (bot.isRunning()) void bot.stop()
  bridge.destroy()
  dedup.destroy()
}

export function startTelegramAdapter(): void {
  console.log('[Telegram] Starting bot...')
  console.log(`[Telegram] Server: ${config.serverUrl}`)
  console.log(`[Telegram] Allowed users: ${config.telegram.allowedUsers.length === 0 ? 'paired users only' : config.telegram.allowedUsers.join(', ')}`)
  void adapterMigrationLifecycle.track(attachmentStore.gc()).catch((err) => {
    console.warn('[Telegram] AttachmentStore.gc failed:', err instanceof Error ? err.message : err)
  })
  void syncTelegramBotCommands(bot.api).then(() => console.log('[Telegram] Command menu synced')).catch((err) => console.warn('[Telegram] Command menu sync failed:', err instanceof Error ? err.message : err))
  void bot.start({ onStart: () => {
    reportChannelState('online')
    console.log('[Telegram] Bot is running!')
  } })
  registerAdapterShutdown(async () => {
    console.log('[Telegram] Shutting down...')
    streamDelivery.destroy()
    tgImageWatchers.clear()
    if (bot.isRunning()) await bot.stop()
    bridge.destroy()
    dedup.destroy()
  })
}
