import { reportChannelState } from '../common/channel-state.js'
import { ProjectPicker, formatProjectPicker } from '../common/project-selection-router.js'
import { adapterMigrationLifecycle, registerAdapterShutdown } from '../common/migration-lifecycle.js'
import { waitForWhatsAppCredsSave } from './session.js'
/**
 * WhatsApp Adapter for EchoFlow AgentMates Desktop
 *
 * Uses WhatsApp Web via Baileys. Link the account from Desktop Settings first,
 * then run: bun run whatsapp
 */

import * as path from 'node:path'
import {
  jidNormalizedUser,
  normalizeMessageContent,
  type proto,
} from '@whiskeysockets/baileys'
import { WsBridge, isRuntimeGuideRejection, type ServerMessage, type AttachmentRef } from '../common/ws-bridge.js'
import { MessageDedup } from '../common/message-dedup.js'
import { loadConfig } from '../common/config.js'
import {
  formatImHelp,
  formatImPrompt,
  formatImStatus,
  formatPermissionRequest,
} from '../common/format.js'
import {
  formatPermissionInstructions,
  type PermissionDecision,
} from '../common/permission.js'
import { SessionStore, SessionStoreError, type SessionEntry } from '../common/session-store.js'
import { prepareStop, SessionRebuild } from '../common/chat-runtime.js'
import {
  captureImPermissionCommands, formatImPermissionSubmissionNotice, submitImPermissionDecision, syncImPermissionState,
} from '../common/permission-sync.js'
import { SessionSelectionController } from '../common/session-selection.js'
import { createAdapterClient } from '../common/adapter-client.js'
import {
  captureSessionBinding, checkSessionBinding, connectCreatedSession, matchesSocketBinding,
  restoreStoredSessionBinding, sessionCommandNotice, sessionRestoreNotice,
  type SessionBinding, type SessionRestoreResult,
} from '../common/session-recovery.js'
import { normalizeAccountJid } from './storageAdoption.js'
import { ECHOFLOW_PRODUCT_NAME } from '../common/brand.js'
import { isAllowedUser, tryPair } from '../common/pairing.js'
import { buildWhatsAppPairingNotice } from './pairing-notice.js'
import { AttachmentStore } from '../common/attachment/attachment-store.js'
import { checkAttachmentLimit } from '../common/attachment/attachment-limits.js'
import { ImageBlockWatcher } from '../common/attachment/image-block-watcher.js'
import type { PendingUpload } from '../common/attachment/attachment-types.js'
import { loadSafeOutboundImage } from '../common/attachment/outbound-image.js'
import {
  closeWhatsAppSocket,
  createWhatsAppSocket,
  hasWhatsAppAuth,
  isWhatsAppLoggedOut,
  whatsAppDirectoryId,
  WhatsAppAccountChangedError,
  type WhatsAppSocket,
} from './session.js'
import { WhatsAppMediaService } from './media.js'
import {
  buildWhatsAppThinkingPreview,
  formatWhatsAppOutboundText,
  splitWhatsAppText,
} from './format.js'

const WHATSAPP_TEXT_LIMIT = 4000
const RECONNECT_BASE_MS = 1000
const RECONNECT_MAX_MS = 30_000

const config = loadConfig()
const authDir = config.whatsapp.authDir
const directoryId = whatsAppDirectoryId(authDir)
if (!directoryId || !hasWhatsAppAuth(authDir)) {
  console.error('[WhatsApp] No linked WhatsApp account found. Bind with QR in Desktop Settings first.')
  process.exit(1)
}

const bridge = new WsBridge(config.serverUrl, 'whatsapp')
const dedup = new MessageDedup()
let accountId: string | undefined
let accountRetired = false
const sessionStore = new SessionStore(undefined, {
  platform: 'whatsapp',
  get accountId() { return currentAccount() },
})
const { httpClient, defaultWorkDir, enqueue } = createAdapterClient(config, config.whatsapp)
const attachmentStore = new AttachmentStore()
attachmentStore.gc().catch((err) => {
  console.warn('[WhatsApp] AttachmentStore.gc failed:', err instanceof Error ? err.message : err)
})

let sock: WhatsAppSocket
let media: WhatsAppMediaService
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let reconnectAttempts = 0
let shuttingDown = false

const accumulatedText = new Map<string, string>()
const accumulatedThinkingText = new Map<string, string>()
const thinkingNotices = new Set<string>()
const pendingProjectSelection = new ProjectPicker(httpClient)
const runtimeStates = new Map<string, ChatRuntimeState>()
const pendingPermissions = new Map<string, Set<string>>()
const promptedPermissions = new Map<string, Set<string>>()
const submittingPermissions = new Map<string, Set<string>>()
const imageWatchers = new Map<string, ImageBlockWatcher>()

const sessionSelectionController = new SessionSelectionController({
  httpClient,
  bridge,
  sessionStore,
  sendNotice: async (chatId, text) => { await sendWhatsAppText(chatId, text) },
  onServerMessage: handleServerMessage,
  clearTransientState: clearTransientChatState,
  clearProjectSelection: (chatId) => { pendingProjectSelection.delete(chatId) },
  isBusy: (chatId) => {
    const runtime = getRuntimeState(chatId)
    return runtime.state !== 'idle' || runtime.pendingPermissionCount > 0
      || (pendingPermissions.get(chatId)?.size ?? 0) > 0
  },
})

type ChatRuntimeState = {
  state: 'idle' | 'thinking' | 'streaming' | 'tool_executing' | 'permission_pending'
  verb?: string
  model?: string
  pendingPermissionCount: number
}

function getRuntimeState(chatId: string): ChatRuntimeState {
  let state = runtimeStates.get(chatId)
  if (!state) {
    state = { state: 'idle', pendingPermissionCount: 0 }
    runtimeStates.set(chatId, state)
  }
  return state
}

function getImageWatcher(chatId: string): ImageBlockWatcher {
  let watcher = imageWatchers.get(chatId)
  if (!watcher) {
    watcher = new ImageBlockWatcher()
    imageWatchers.set(chatId, watcher)
  }
  return watcher
}

function clearReplyState(chatId: string): void {
  accumulatedText.delete(chatId)
  accumulatedThinkingText.delete(chatId)
  thinkingNotices.delete(chatId)
  imageWatchers.delete(chatId)
}

function clearTransientChatState(chatId: string): void {
  clearReplyState(chatId)
  const runtime = getRuntimeState(chatId)
  runtime.state = 'idle'
  runtime.verb = undefined
  runtime.pendingPermissionCount = 0
  pendingPermissions.delete(chatId)
  promptedPermissions.delete(chatId)
  submittingPermissions.delete(chatId)
}

// A Baileys reconnect can replace the device, but a different account needs
// a fresh runtime. Old callbacks must never use the replacement transport.
function currentAccount(): string | undefined {
  if (accountRetired) return
  if (whatsAppDirectoryId(authDir) !== directoryId) {
    retireAccount()
    return
  }
  const connected = normalizeAccountJid(sock?.user?.id, jidNormalizedUser)
  const configured = config.whatsapp.accountJid
  if ((!configured || normalizeAccountJid(configured, jidNormalizedUser) === connected) && (!accountId || accountId === connected)) {
    accountId = connected
    return connected
  }
  retireAccount()
}

function retireAccount(): void {
  if (accountRetired) return
  accountRetired = true
  if (reconnectTimer) clearTimeout(reconnectTimer)
  bridge.destroy()
  for (const chatId of runtimeStates.keys()) {
    clearTransientChatState(chatId)
    pendingProjectSelection.delete(chatId)
    sessionSelectionController.clear(chatId)
  }
  runtimeStates.clear()
  reportChannelState('offline')
  void adapterMigrationLifecycle.track(
    closeWhatsAppSocket(sock, 'account changed').then(() => waitForWhatsAppCredsSave(authDir)),
  )
  console.warn('[WhatsApp] Account changed. Reconnect the adapter.')
}

async function sendWhatsAppText(jid: string, text: string): Promise<void> {
  const chunks = splitWhatsAppText(text, WHATSAPP_TEXT_LIMIT)
  for (const chunk of chunks) {
    if (!currentAccount() && accountRetired) return
    await sock.sendMessage(jid, { text: chunk })
  }
}

async function sendHelp(jid: string): Promise<void> {
  await sendWhatsAppText(jid, `${ECHOFLOW_PRODUCT_NAME} WhatsApp 已就绪。\n\n${formatImHelp()}`)
}

async function handlePermissionDecision(chatId: string, decision: PermissionDecision): Promise<void> {
  const socket = bridge.getSessionSignal(chatId)
  const pending = socket && (socket.aborted || !matchesSocketBinding(socket, sessionStore.get(chatId)))
    ? undefined : pendingPermissions.get(chatId)
  const result = submitImPermissionDecision(chatId, decision, pending, submittingPermissions, bridge)
  await sendWhatsAppText(chatId, formatImPermissionSubmissionNotice(result, decision.requestId))
}

async function ensureExistingSession(chatId: string): Promise<SessionRestoreResult> {
  return await restoreStoredSessionBinding({
    chatId,
    bridge,
    sessionStore,
    httpClient,
    onServerMessage: (msg) => handleServerMessage(chatId, msg),
    logPrefix: '[WhatsApp]',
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
    // best-effort status
  }

  return formatImStatus({
    sessionId: stored.sessionId,
    projectName,
    branch,
    model: runtime.model,
    state: runtime.state,
    verb: runtime.verb,
    pendingPermissionCount: runtime.pendingPermissionCount,
  })
}

async function ensureSession(chatId: string): Promise<SessionBinding | false> {
  const result = await ensureExistingSession(chatId)
  if (result.status === 'restored') return captureSessionBinding(chatId, bridge, sessionStore, result)
  if (result.status === 'unavailable') {
    await sendWhatsAppText(chatId, sessionRestoreNotice(result))
    return false
  }

  const workDir = defaultWorkDir
  if (workDir) {
    return await openSessionForChat(chatId, workDir, null)
  }

  await showProjectPicker(chatId)
  return false
}

async function createSessionForChat(chatId: string, workDir: string, rebuild?: SessionRebuild): Promise<boolean> {
  return Boolean(await openSessionForChat(chatId, workDir, rebuild ? null : undefined, rebuild))
}

async function openSessionForChat(
  chatId: string,
  workDir: string,
  expected: SessionEntry | null | undefined,
  rebuild?: SessionRebuild,
): Promise<SessionBinding | false> {
  sessionSelectionController.clear(chatId)
  try {
    const previous = checkSessionBinding(chatId, sessionStore, expected)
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
      await sendWhatsAppText(chatId, '连接服务器超时，请重试。')
      return false
    }
    target.assertReady()
    return target
  } catch (err) {
    if (rebuild && !rebuild.isCurrent()) return false
    await sendWhatsAppText(chatId, `无法创建会话: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

async function showProjectPicker(chatId: string): Promise<void> {
  sessionSelectionController.clear(chatId)
  try {
    const scope = await pendingProjectSelection.list(chatId)
    await sendWhatsAppText(chatId, formatProjectPicker(scope, defaultWorkDir))
  } catch (err) {
    await sendWhatsAppText(chatId, `无法获取项目列表: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function dispatchOutboundMedia(chatId: string, pending: PendingUpload): Promise<void> {
  try {
    const loaded = await loadSafeOutboundImage(pending, sessionStore.get(chatId)?.workDir)
    if (loaded.ok === false) {
      console.warn('[WhatsApp] Outbound image rejected:', loaded.reason)
      return
    }
    const { buffer, mime } = loaded
    if (!currentAccount()) return
    await media.sendMedia(chatId, buffer, mime, pending.alt)
  } catch (err) {
    console.error('[WhatsApp] dispatchOutboundMedia failed:', err instanceof Error ? err.message : err)
  }
}

async function handleServerMessage(chatId: string, msg: ServerMessage): Promise<void> {
  if (!currentAccount()) return
  const socket = bridge.getSessionSignal(chatId)
  if (socket && (socket.aborted || !matchesSocketBinding(socket, sessionStore.get(chatId)))) return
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
    // A reconnect can miss the terminal frame while other approvals are still pending.
    if (msg.type === 'permission_requests_snapshot' && msg.turnActive === false) clearReplyState(chatId)
    if (msg.type === 'error') await sendWhatsAppText(chatId, msg.message)
    for (const id of settled) await sendWhatsAppText(chatId, `权限请求 ${id} 已不再等待确认。`)
    return
  }

  switch (msg.type) {
    case 'connected':
      break


    case 'status':
      runtime.state = msg.state
      runtime.verb = typeof msg.verb === 'string' ? msg.verb : undefined
      if (msg.state === 'idle') clearReplyState(chatId)
      if (msg.state === 'thinking' && !thinkingNotices.has(chatId)) {
        thinkingNotices.add(chatId)
        await sendWhatsAppText(chatId, '思考中...')
      }
      break

    case 'content_start':
      if (msg.blockType === 'text') {
        accumulatedThinkingText.delete(chatId)
      }
      break

    case 'content_delta':
      if (msg.text) {
        accumulatedThinkingText.delete(chatId)
        accumulatedText.set(chatId, (accumulatedText.get(chatId) ?? '') + msg.text)
        const newUploads = getImageWatcher(chatId).feed(msg.text)
        for (const pending of newUploads) {
          void dispatchOutboundMedia(chatId, pending)
        }
      }
      break

    case 'thinking': {
      const update = buildWhatsAppThinkingPreview(
        accumulatedThinkingText.get(chatId) ?? '',
        msg.text ?? '',
      )
      accumulatedThinkingText.set(chatId, update.fullText)
      break
    }

    case 'permission_request': {
      const pending = pendingPermissions.get(chatId) ?? new Set<string>()
      const prompted = promptedPermissions.get(chatId) ?? new Set<string>()
      if (prompted.has(msg.requestId) || submittingPermissions.get(chatId)?.has(msg.requestId)) break
      prompted.add(msg.requestId)
      promptedPermissions.set(chatId, prompted)
      pending.add(msg.requestId)
      pendingPermissions.set(chatId, pending)
      runtime.pendingPermissionCount = pending.size
      runtime.state = 'permission_pending'
      const text = `${formatPermissionRequest(msg.toolName, msg.input, msg.requestId)}\n\n${formatPermissionInstructions(msg.requestId)}`
      await sendWhatsAppText(chatId, text)
      break
    }

    case 'message_complete': {
      runtime.state = 'idle'
      runtime.verb = undefined
      const text = accumulatedText.get(chatId)
      clearReplyState(chatId)
      if (text?.trim()) await sendWhatsAppText(chatId, formatWhatsAppOutboundText(text))
      break
    }

    case 'error':
      if (isRuntimeGuideRejection(msg)) {
        await sendWhatsAppText(chatId, `错误: ${msg.message}`)
        break
      }
      runtime.state = 'idle'
      runtime.verb = undefined
      clearReplyState(chatId)
      if (msg.message && /Invalid.*signature.*thinking/i.test(msg.message)) {
        const rebuild = new SessionRebuild(bridge, sessionStore, chatId, () => runtimeStates.get(chatId))
        if (!rebuild.isCurrent()) return
        const workDir = rebuild.workDir
        if (workDir) {
          await sendWhatsAppText(chatId, '会话上下文已失效，正在自动重建...')
          if (!rebuild.deleteIfCurrent()) return
          clearTransientChatState(chatId)
          bridge.resetSession(chatId)
          const ok = await createSessionForChat(chatId, workDir, rebuild)
          if (!rebuild.isCurrent()) return
          await sendWhatsAppText(chatId, ok ? '已重建会话，请重新发送消息。' : '重建会话失败，请发送 /new 手动新建。')
        } else {
          await sendWhatsAppText(chatId, '会话上下文已失效，请发送 /new 新建会话。')
        }
      } else {
        await sendWhatsAppText(chatId, `错误: ${msg.message}`)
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

async function startNewSession(chatId: string, query?: string): Promise<void> {
  sessionSelectionController.clear(chatId)
  const expected = SessionRebuild.beforeSelection(sessionStore, chatId, runtimeStates.get(chatId))
  const project = query
    ? await pendingProjectSelection.select(chatId, query, text => sendWhatsAppText(chatId, text))
    : null
  if (query && !project) return

  sessionStore.delete(chatId, expected())
  bridge.resetSession(chatId)
  clearReplyState(chatId)
  pendingProjectSelection.delete(chatId)
  pendingPermissions.delete(chatId)
  promptedPermissions.delete(chatId)
  submittingPermissions.delete(chatId)
  runtimeStates.delete(chatId)

  const workDir = project?.realPath ?? defaultWorkDir
  if (!workDir) return showProjectPicker(chatId)
  if (await openSessionForChat(chatId, workDir, null)) {
    const message = project
      ? `已新建会话：${project.projectName}${project.branch ? ` (${project.branch})` : ''}`
      : '已新建会话，可以开始对话了。'
    await sendWhatsAppText(chatId, message)
  }
}

async function routeUserMessage(
  chatId: string,
  userId: string,
  displayName: string,
  text: string,
  attachments: AttachmentRef[],
  loadAttachments?: () => Promise<AttachmentRef[]>,
  hasMedia = attachments.length > 0,
): Promise<void> {
  if (!currentAccount()) return
  if (!isAllowedUser('whatsapp', userId)) {
    const success = !hasMedia
      ? tryPair(text.trim(), { userId, displayName }, 'whatsapp')
      : false
    await sendWhatsAppText(chatId, buildWhatsAppPairingNotice(success))
    return
  }

  const command = hasMedia ? '' : text.trim()
  const stop = command === '/stop' ? prepareStop(bridge, sessionStore, chatId) : undefined
  const parsePermission = captureImPermissionCommands(pendingPermissions.get(chatId))
  return enqueue(chatId, async () => {
    if (!currentAccount() || !isAllowedUser('whatsapp', userId)) return
    if (command === '/start' || command === '/help') {
      await sendHelp(chatId)
      return
    }
    if (loadAttachments) {
      const target = captureSessionBinding(chatId, bridge, sessionStore)
      attachments = await loadAttachments()
      if (!currentAccount() || !isAllowedUser('whatsapp', userId)) return
      target.assertUnchanged()
    }
    if (!command && attachments.length === 0) return
    if (command.startsWith('/new')) {
      await startNewSession(chatId, command.slice('/new'.length).trim() || undefined)
      return
    }
    if (command === '/projects') {
      await showProjectPicker(chatId)
      return
    }
    if (stop) {
      const { notice } = await stop(ensureExistingSession, 'whatsapp', userId)
      await sendWhatsAppText(chatId, notice)
      return
    }
    if (command === '/status') {
      await sendWhatsAppText(chatId, await buildStatusText(chatId))
      return
    }
    if (command === '/clear') {
      const result = await ensureExistingSession(chatId)
      if (!currentAccount() || !isAllowedUser('whatsapp', userId)) return
      const notice = sessionCommandNotice(chatId, bridge, sessionStore, result)
      if (notice) {
        await sendWhatsAppText(chatId, notice)
        return
      }
      clearTransientChatState(chatId)
      const sent = bridge.sendUserMessage(chatId, '/clear')
      if (sent) getRuntimeState(chatId).state = 'thinking'
      await sendWhatsAppText(chatId, sent ? '已清空当前会话上下文。' : '无法发送 /clear，请先发送 /new 重新连接会话。')
      return
    }

    const permissionDecision = hasMedia ? null : parsePermission(text)
    if (permissionDecision) {
      await handlePermissionDecision(chatId, permissionDecision)
      return
    }

    if (!hasMedia && await sessionSelectionController.handleInput(chatId, command)) return

    if (!hasMedia && pendingProjectSelection.has(chatId)) {
      if (text.trim()) await startNewSession(chatId, text.trim())
      return
    }

    const target = await ensureSession(chatId)
    if (!target || !currentAccount() || !isAllowedUser('whatsapp', userId)) return
    const effective = formatImPrompt(text, hasMedia, attachments.length)
    if (!effective && attachments.length === 0) return
    target.assertReady()
    const sent = bridge.sendUserMessage(chatId, effective, attachments.length ? attachments : undefined)
    if (sent) getRuntimeState(chatId).state = 'thinking'
    if (!sent) {
      await sendWhatsAppText(chatId, '消息发送失败，连接可能已断开。请发送 /new 重新开始。')
    }
  }, sendWhatsAppText)
}

async function collectAttachments(
  message: proto.IWebMessageInfo,
  chatId: string,
): Promise<{ attachments: AttachmentRef[]; rejections: string[] }> {
  const attachments: AttachmentRef[] = []
  const rejections: string[] = []
  try {
    const local = await media.downloadMessageMedia(message, () => sessionStore.get(chatId)?.sessionId ?? chatId)
    if (!local) return { attachments, rejections }
    const check = checkAttachmentLimit(local.kind, local.size, local.mimeType)
    if (check.ok === false) {
      rejections.push(check.hint)
      return { attachments, rejections }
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
    if (err instanceof SessionStoreError) throw err
    console.error('[WhatsApp] download media failed:', err instanceof Error ? err.message : err)
    rejections.push('附件下载失败，请稍后重试。')
  }
  return { attachments, rejections }
}

function isDirectChat(jid: string): boolean {
  return jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid')
}

async function handleIncomingMessage(message: proto.IWebMessageInfo): Promise<void> {
  const key = message.key
  if (!key) return
  const chatId = key.remoteJid
  const messageId = key.id
  if (!chatId || !messageId || key.fromMe) return
  if (chatId === 'status@broadcast' || chatId.endsWith('@broadcast') || !isDirectChat(chatId)) return
  if (!dedup.tryRecord(`${chatId}:${messageId}`)) return

  const content = normalizeMessageContent(message.message ?? undefined)
  const media = content?.imageMessage ?? content?.videoMessage ?? content?.documentMessage
  const text = media?.caption ?? content?.conversation ?? content?.extendedTextMessage?.text ?? ''
  await routeUserMessage(
    chatId,
    chatId,
    message.pushName || chatId,
    text,
    [],
    async () => {
      const { attachments, rejections } = await collectAttachments(message, chatId)
      for (const rejection of rejections) await sendWhatsAppText(chatId, rejection).catch(() => {})
      if (!currentAccount()) return []
      await sock.readMessages([{ remoteJid: chatId, id: messageId, fromMe: false }]).catch(() => {})
      if (!currentAccount()) return []
      await sock.sendPresenceUpdate('composing', chatId).catch(() => {})
      return attachments
    },
    Boolean(media || content?.audioMessage || content?.stickerMessage),
  )
}

export function useWhatsAppSocket(socket: WhatsAppSocket): void {
  sock = socket
  currentAccount()
  media = new WhatsAppMediaService(sock, attachmentStore)
}

async function startSocket(): Promise<void> {
  if (accountRetired || shuttingDown || adapterMigrationLifecycle.isQuiescing) return
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
  const socket = await createWhatsAppSocket({
    authDir, expectedDirectoryId: directoryId, expectedAccountJid: accountId ?? config.whatsapp.accountJid,
  })
  if (accountRetired || shuttingDown || adapterMigrationLifecycle.isQuiescing) {
    await closeWhatsAppSocket(socket, 'adapter stopped')
    await waitForWhatsAppCredsSave(authDir)
    return
  }
  useWhatsAppSocket(socket)
  if (accountRetired) return
  const staleSocket = () => socket !== sock || accountRetired || shuttingDown || adapterMigrationLifecycle.isQuiescing

  socket.ev.on('messages.upsert', ({ type, messages }) => {
    if (type !== 'notify' || staleSocket() || !currentAccount()) return
    for (const message of messages) {
      void adapterMigrationLifecycle.track(handleIncomingMessage(message))
    }
  })

  socket.ev.on('connection.update', (update) => {
    if (staleSocket()) return
    if (update.connection === 'open') {
      if (!currentAccount()) return
      reportChannelState('online')
      reconnectAttempts = 0
      const connectedId = sock.user?.id ?? config.whatsapp.accountJid ?? 'unknown'
      console.log(`[WhatsApp] Connected as ${connectedId}`)
      return
    }
    if (update.connection !== 'close') return
    reportChannelState('reconnecting')
    void adapterMigrationLifecycle.track(waitForWhatsAppCredsSave(authDir).then(() => {
      if (staleSocket()) return
      if (isWhatsAppLoggedOut(update.lastDisconnect?.error)) {
        console.error('[WhatsApp] Account logged out. Rebind with QR in Desktop Settings.')
        return process.exit(1)
      }
      scheduleReconnect()
    }))
  })
}

function scheduleReconnect(): void {
  if (accountRetired || shuttingDown || adapterMigrationLifecycle.isQuiescing) return
  if (reconnectTimer) return
  const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** reconnectAttempts)
  reconnectAttempts += 1
  console.warn(`[WhatsApp] Connection closed. Reconnecting in ${delay}ms...`)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    adapterMigrationLifecycle.track(startSocket()).catch((err) => {
      if (err instanceof WhatsAppAccountChangedError) return retireAccount()
      console.error('[WhatsApp] Reconnect failed:', err instanceof Error ? err.message : err)
      scheduleReconnect()
    })
  }, delay)
}

console.log('[WhatsApp] Starting adapter...')
console.log(`[WhatsApp] Server: ${config.serverUrl}`)
console.log(`[WhatsApp] Auth dir: ${authDir}`)
console.log(`[WhatsApp] Allowed users: ${config.whatsapp.allowedUsers.length === 0 ? 'paired users only' : config.whatsapp.allowedUsers.join(', ')}`)

export async function startWhatsAppAdapter(): Promise<void> {
  registerAdapterShutdown(async () => {
    console.log('[WhatsApp] Shutting down...')
    shuttingDown = true
    if (reconnectTimer) clearTimeout(reconnectTimer)
    if (sock && !accountRetired) await closeWhatsAppSocket(sock, 'SIGINT')
    bridge.destroy()
    dedup.destroy()
    await waitForWhatsAppCredsSave(authDir)
  })
  await adapterMigrationLifecycle.track(startSocket())
}

export { bridge, dedup, sessionStore, sessionSelectionController, handleServerMessage, getRuntimeState, clearTransientChatState, createSessionForChat, showProjectPicker, routeUserMessage, handleIncomingMessage, startNewSession }
