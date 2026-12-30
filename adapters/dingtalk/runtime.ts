import { reportChannelState } from '../common/channel-state.js'
import { adapterMigrationLifecycle, registerAdapterShutdown } from '../common/migration-lifecycle.js'
/**
 * DingTalk Adapter for EchoFlow AgentMates Desktop.
 *
 * Uses DingTalk Stream to receive bot messages without a public webhook.
 * The desktop Settings page stores clientId/clientSecret via QR registration.
 */

import path from 'node:path'
import { DWClient, TOPIC_CARD, TOPIC_ROBOT } from 'dingtalk-stream'
import { WsBridge, isRuntimeGuideRejection, type ServerMessage, type AttachmentRef } from '../common/ws-bridge.js'
import { prepareStop } from '../common/chat-runtime.js'
import { MessageDedup } from '../common/message-dedup.js'
import { MessageBuffer } from '../common/message-buffer.js'
import { loadConfig } from '../common/config.js'
import { formatImHelp, formatImPrompt, formatImStatus, formatPermissionRequest, splitMessage } from '../common/format.js'
import { formatPermissionInstructions, type PermissionDecision } from '../common/permission.js'
import { sameSessionBinding, SessionStore, type SessionEntry } from '../common/session-store.js'
import {
  captureImPermissionCommands,
  formatImPermissionSubmissionNotice,
  imPermissionInstance,
  submitImPermissionDecision,
  syncImPermissionState,
} from '../common/permission-sync.js'
import { SessionSelectionController } from '../common/session-selection.js'
import { type RecentProject } from '../common/http-client.js'
import { createAdapterClient } from '../common/adapter-client.js'
import {
  formatProjectPicker,
  formatProjectSelectionOutcome,
  ProjectSelectionController,
  ProjectPicker,
} from '../common/project-selection-router.js'
import {
  captureSessionBinding, checkSessionBinding, connectCreatedSession, matchesSocketBinding,
  restoreStoredSessionBinding, sessionCommandNotice, sessionRestoreNotice,
  type SessionBinding, type SessionRestoreResult,
} from '../common/session-recovery.js'
import { ECHOFLOW_PRODUCT_NAME } from '../common/brand.js'
import { isAllowedUser, tryPair } from '../common/pairing.js'
import { PAIRING_SUCCESS } from '../common/pairing-notice.js'
import { AttachmentStore } from '../common/attachment/attachment-store.js'
import { checkAttachmentLimit } from '../common/attachment/attachment-limits.js'
import {
  extractDingTalkAttachments,
  extractDingTalkText,
  getDingTalkChatId,
  getDingTalkSenderId,
  isDingTalkDirectMessage,
  hasDingTalkMedia,
  parseDingTalkPayload,
  type DingTalkRobotMessage,
} from './helpers.js'
import { withDeadline, readResponseBytes } from '../common/transport.js'
import { DingTalkMediaService } from './media.js'
import {
  DingTalkAiCardService,
  getImCardRequestTimeoutMs,
  isRetryableDingTalkRejection,
  type DingTalkAiCardInstance,
  type DingTalkAiCardTarget,
} from './ai-card.js'
import { DingTalkCardReceipts } from './card-receipts.js'
import {
  buildDingTalkPermissionCardParams,
  DINGTALK_PERMISSION_CARD_CALLBACK_ROUTE,
  parseDingTalkPermissionCardCallback,
} from './permission-card.js'
import { finishAndResetDingTalkStreamingState, flushDingTalkAiCard, resetDingTalkStreamingState } from './stream-state.js'

const DINGTALK_API = 'https://api.dingtalk.com'

const config = loadConfig()
if (!config.dingtalk.clientId || !config.dingtalk.clientSecret) {
  console.error('[DingTalk] Missing DINGTALK_CLIENT_ID / DINGTALK_CLIENT_SECRET. Bind with QR auth in Desktop Settings or set env.')
  process.exit(1)
}
const { httpClient, defaultWorkDir, enqueue } = createAdapterClient(config, config.dingtalk)

const bridge = new WsBridge(config.serverUrl, 'dingtalk', undefined, { onDisconnect: interruptReply })
const dedup = new MessageDedup()
const sessionStore = new SessionStore(undefined, { platform: 'dingtalk', accountId: config.dingtalk.clientId })
const attachmentStore = new AttachmentStore()
const media = new DingTalkMediaService(attachmentStore)
const aiCards = new DingTalkAiCardService(getAccessToken, config.dingtalk.clientId)
const sessionWebhooks = new Map<string, string>()
const projectPicker = new ProjectPicker(httpClient)
const projectSelectionController = new ProjectSelectionController({
  picker: projectPicker,
  beforeSelection: chatId => {
    const previous = sessionStore.get(chatId)
    return () => previous
  },
  httpClient,
  defaultWorkDir,
  prepareNewSession,
  createSession: (chatId, workDir) => createSessionForChat(chatId, workDir, null),
})
const runtimeStates = new Map<string, ChatRuntimeState>()
const aiCardBuffers = new Map<string, MessageBuffer>()
const aiCardTargets = new Map<string, DingTalkAiCardTarget>()
const streamingCards = new Map<string, Promise<DingTalkAiCardInstance | null>>()
const streamingCardText = new Map<string, string>()
const replyTurns = new Map<string, {
  binding: SessionEntry
  socket: AbortSignal
  ids: string[]
  stopping?: boolean
  pending?: string
}>()
const pendingPermissions = new Map<string, Set<string>>()
const submittingPermissions = new Map<string, Set<string>>()
const pendingPermissionRecipients = new Map<string, Map<string, string | null>>()

let accessTokenCache: { token: string; expiresAt: number } | null = null

attachmentStore.gc().catch((err) => {
  console.warn('[DingTalk] AttachmentStore.gc failed:', err instanceof Error ? err.message : err)
})

const sessionSelectionController = new SessionSelectionController({
  httpClient,
  bridge,
  sessionStore,
  sendNotice: async (chatId, text) => { await sendText(chatId, text) },
  onServerMessage: handleServerMessage,
  clearTransientState: clearTransientChatState,
  clearProjectSelection: (chatId) => { projectSelectionController.clear(chatId) },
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

async function postDingTalk(url: string, body: object, token?: string, parent?: AbortSignal) {
  return withDeadline('DingTalk request', async signal => {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'x-acs-dingtalk-access-token': token } : {}),
      },
      body: JSON.stringify(body),
      signal,
    })
    const bytes = await readResponseBytes(response, signal, 128 * 1024)
    let data: { accessToken?: string; expireIn?: number; errcode?: number; message?: string } | undefined
    try { data = JSON.parse(bytes.toString('utf8')) } catch { /* Some webhook replies are empty. */ }
    return { response, data }
  }, { timeoutMs: getImCardRequestTimeoutMs(), signal: parent })
}

async function getAccessToken(signal?: AbortSignal): Promise<string> {
  const now = Date.now()
  if (accessTokenCache && accessTokenCache.expiresAt > now + 60_000) {
    return accessTokenCache.token
  }

  const { response: res, data } = await postDingTalk(`${DINGTALK_API}/v1.0/oauth2/accessToken`, {
    appKey: config.dingtalk.clientId,
    appSecret: config.dingtalk.clientSecret,
  }, undefined, signal)
  if (!res.ok || !data?.accessToken) {
    throw new Error(data?.message || `accessToken request failed: ${res.status}`)
  }

  accessTokenCache = {
    token: data.accessToken,
    expiresAt: now + Number(data.expireIn ?? 7200) * 1000,
  }
  return data.accessToken
}

async function sendText(chatId: string, text: string, options: { requireDelivery?: boolean } = {}): Promise<void> {
  const sessionWebhook = sessionWebhooks.get(chatId)
  if (!sessionWebhook) {
    const message = `[DingTalk] Missing sessionWebhook for ${chatId}; cannot send response`
    if (options.requireDelivery) throw new Error(message)
    console.warn(message)
    return
  }

  const token = await getAccessToken()
  const chunks = splitMessage(text, 3500)
  for (const [index, chunk] of chunks.entries()) {
    const segment = `[DingTalk] sendText failed: segment ${index + 1}/${chunks.length}`
    const send = () => postDingTalk(sessionWebhook, {
      msgtype: 'markdown',
      markdown: { title: ECHOFLOW_PRODUCT_NAME, text: chunk },
    }, token)
    let result
    try {
      result = await send()
      const { response, data } = result
      if (options.requireDelivery && isRetryableDingTalkRejection(response, data?.errcode)) {
        result = await send()
      }
    } catch (error) {
      throw new Error(`${segment} unconfirmed`, { cause: error })
    }
    const { response, data } = result
    if (response.ok && data?.errcode === 0) continue
    const message = `${segment} HTTP ${response.status} ${data?.errcode ?? 'unconfirmed'}`
    if (options.requireDelivery) throw new Error(message)
    console.warn(message)
    return
  }
}

function getAiCardBuffer(chatId: string): MessageBuffer {
  let buffer = aiCardBuffers.get(chatId)
  if (!buffer) {
    const socket = bridge.getSessionSignal(chatId)
    buffer = new MessageBuffer(
      async (text, isComplete) => {
        if (socket?.aborted || socket !== bridge.getSessionSignal(chatId) || aiCardBuffers.get(chatId) !== buffer) return
        if (isComplete) {
          streamingCardText.set(chatId, (streamingCardText.get(chatId) ?? '') + text)
          return
        }
        await flushToAiCard(chatId, text, false)
      },
      1200,
      200,
    )
    aiCardBuffers.set(chatId, buffer)
  }
  return buffer
}

function getOrCreateAiCard(chatId: string, signal: AbortSignal): Promise<DingTalkAiCardInstance | null> | null {
  const target = aiCardTargets.get(chatId)
  if (!target) return null

  let card = streamingCards.get(chatId)
  if (!card) {
    card = aiCards.createForTarget(target, { signal })
    streamingCards.set(chatId, card)
  }
  return card
}

function replyBinding(chatId: string, socket: AbortSignal): SessionEntry | null {
  try {
    const binding = sessionStore.get(chatId)
    if (binding && binding.sessionId === bridge.getSessionId(chatId) && matchesSocketBinding(socket, binding)) return binding
  } catch (error) {
    discardReply(chatId)
    throw error
  }
  discardReply(chatId)
  return null
}

async function flushToAiCard(chatId: string, newText: string, isComplete: boolean): Promise<void> {
  const socket = bridge.getSessionSignal(chatId)
  const owner = bridge.getSessionId(chatId)
  if (socket?.aborted || (socket && owner && !replyBinding(chatId, socket))) return
  const signal = socket ? AbortSignal.any([socket, adapterMigrationLifecycle.signal]) : adapterMigrationLifecycle.signal
  let receipts: DingTalkCardReceipts | undefined
  if (isComplete) {
    const sessionId = owner ?? sessionStore.get(chatId)?.sessionId ?? null
    receipts = new DingTalkCardReceipts(config.dingtalk.clientId, chatId, sessionId)
  }
  await flushDingTalkAiCard(
    { aiCardBuffers, streamingCards, streamingCardText },
    chatId,
    newText,
    isComplete,
    {
      getOrCreateCard: () => getOrCreateAiCard(chatId, signal),
      sendText: (text) => sendText(chatId, text, { requireDelivery: true }),
      aiCards,
      transport: { signal, receipts },
    },
  )
}

function interruptReply(chatId: string): void {
  const runtime = getRuntimeState(chatId)
  if (!runtime.pendingPermissionCount) runtime.state = 'idle'
  runtime.verb = undefined
  const turn = replyTurns.get(chatId)
  // Only bytes still in the buffer are known never to have reached the card transport.
  // A failed reconnect can close again before it receives the opening snapshot.
  const pending = turn?.pending ?? aiCardBuffers.get(chatId)?.takePending()
  const socket = bridge.getSessionSignal(chatId)
  discardReply(chatId)
  if (!pending || !turn || turn.stopping || turn.binding.sessionId !== bridge.getSessionId(chatId) ||
      (turn.socket !== socket && !turn.pending)) return
  turn.pending = pending
  replyTurns.set(chatId, turn)
  // WsBridge removes a terminal connection after calling onDisconnect.
  queueMicrotask(() => {
    if (!bridge.hasSession(chatId) && replyTurns.get(chatId) === turn) replyTurns.delete(chatId)
  })
}

function bindReplyTurn(chatId: string, msg: ServerMessage, socket: AbortSignal): void {
  const previous = replyTurns.get(chatId)
  const binding = replyBinding(chatId, socket)
  if (!binding) return
  const replay = msg.type === 'user_message_replay'
  const ids: string[] = replay ? (msg.messageUuid ? [msg.messageUuid] : []) : msg.messageUuids
  if (previous && sameSessionBinding(binding, previous.binding)) {
    // Members of a merged batch and live guides are not separate replies.
    const live = previous.socket === socket
    if (live && replay && (msg.guideId || previous.ids.includes(msg.messageUuid))) return
    // A live sync_state can lack CLI IDs. Its permission snapshot confirms whether the turn ended.
    if (live && msg.type === 'input_turn_snapshot' && !ids.length) return
    const matches = ids.length === previous.ids.length && ids.every((id, i) => id === previous.ids[i])
    if (matches && live) return
    if (matches && msg.type === 'input_turn_snapshot' && previous.socket.aborted && previous.pending) {
      replyTurns.set(chatId, { binding, socket, ids })
      getAiCardBuffer(chatId).append(previous.pending)
      return
    }
  }
  if (previous) discardReply(chatId)
  if (ids.length) replyTurns.set(chatId, { binding, socket, ids })
}

function discardReply(chatId: string): void {
  replyTurns.delete(chatId)
  resetDingTalkStreamingState({ aiCardBuffers, streamingCards, streamingCardText }, chatId)
}

function clearTransientChatState(chatId: string): void {
  discardReply(chatId)
  clearPendingPermissions(chatId)
  const runtime = getRuntimeState(chatId)
  runtime.state = 'idle'
  runtime.verb = undefined
  runtime.pendingPermissionCount = 0
}

function clearPendingPermissions(chatId: string): void {
  pendingPermissionRecipients.delete(chatId)
  pendingPermissions.delete(chatId)
  submittingPermissions.delete(chatId)
}

async function ensureExistingSession(chatId: string): Promise<SessionRestoreResult> {
  return await restoreStoredSessionBinding({
    chatId,
    bridge,
    sessionStore,
    httpClient,
    onServerMessage: (msg) => handleServerMessage(chatId, msg),
    logPrefix: '[DingTalk]',
    clearTransientState: () => clearTransientChatState(chatId),
  })
}

async function buildStatusText(chatId: string): Promise<string> {
  const result = await ensureExistingSession(chatId)
  const sessionId = result.status === 'missing' ? null : result.session?.sessionId ?? null
  const receipts = new DingTalkCardReceipts(config.dingtalk.clientId, chatId, sessionId)
  const withReceipts = (status: string) => [status, receipts.describe()].filter(Boolean).join('\n\n')
  if (result.status !== 'restored') return withReceipts(sessionRestoreNotice(result))
  const stored = result.session

  const runtime = getRuntimeState(chatId)
  let projectName = path.basename(stored.workDir) || stored.workDir
  let branch: string | null = null

  try {
    const gitInfo = await httpClient.getGitInfo(stored.sessionId)
    projectName = gitInfo.repoName || path.basename(gitInfo.workDir) || projectName
    branch = gitInfo.branch
  } catch {
    // Status should still be useful when git lookup fails.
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
    // Ignore task lookup failures.
  }

  return withReceipts(formatImStatus({
    sessionId: stored.sessionId,
    projectName,
    branch,
    model: runtime.model,
    state: runtime.state,
    verb: runtime.verb,
    pendingPermissionCount: runtime.pendingPermissionCount,
    taskCounts,
  }))
}

async function ensureSession(chatId: string): Promise<SessionBinding | false> {
  const result = await ensureExistingSession(chatId)
  if (result.status === 'restored') return captureSessionBinding(chatId, bridge, sessionStore, result)
  if (result.status === 'unavailable') {
    await sendText(chatId, sessionRestoreNotice(result))
    return false
  }

  return await openSessionForChat(chatId, defaultWorkDir, null)
}

async function createSessionForChat(chatId: string, workDir: string, expected?: SessionEntry | null): Promise<boolean> {
  return Boolean(await openSessionForChat(chatId, workDir, expected))
}

async function openSessionForChat(
  chatId: string,
  workDir: string,
  expected: SessionEntry | null | undefined,
): Promise<SessionBinding | false> {
  sessionSelectionController.clear(chatId)
  try {
    const previous = checkSessionBinding(chatId, sessionStore, expected)
    bridge.resetSession(chatId)
    clearTransientChatState(chatId)

    const sessionId = await httpClient.createSession(workDir)
    const target = connectCreatedSession(
      chatId, bridge, sessionStore, previous, { sessionId, workDir }, msg => handleServerMessage(chatId, msg),
    )
    const opened = await bridge.waitForOpen(chatId)
    if (!opened) {
      await sendText(chatId, '⚠️ 连接服务器超时，请重试。')
      return false
    }
    target.assertReady()
    return target
  } catch (err) {
    await sendText(chatId, `❌ 无法创建会话: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

function formatProjectList(projects: RecentProject[]): string {
  const lines = projects.slice(0, 10).map((project, index) => {
    const branch = project.branch ? ` (${project.branch})` : ''
    return `${index + 1}. **${project.projectName}**${branch}\n   ${project.realPath}`
  })
  return `选择项目（回复编号）：\n\n${lines.join('\n\n')}\n\n也可以发送 /new <编号或名称>`
}

async function showProjectPicker(chatId: string): Promise<void> {
  sessionSelectionController.clear(chatId)
  try {
    const projects = await projectSelectionController.listProjects(chatId)
    const scopeHint = projectPicker.notice(chatId)
    if (projects.length === 0) {
      await sendText(chatId, scopeHint || formatProjectPicker({ projects: [], filteredCount: 0 }, defaultWorkDir))
      return
    }
    await sendText(chatId, [formatProjectList(projects), scopeHint].filter(Boolean).join('\n\n'))
  } catch (err) {
    await sendText(chatId, `❌ 无法获取项目列表: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function prepareNewSession(chatId: string, expected = sessionStore.get(chatId)): void {
  sessionStore.delete(chatId, expected)
  sessionSelectionController.clear(chatId)
  bridge.resetSession(chatId)
  clearTransientChatState(chatId)
  runtimeStates.delete(chatId)
}

async function handleServerMessage(chatId: string, msg: ServerMessage): Promise<void> {
  const socket = bridge.getSessionSignal(chatId)
  if (socket?.aborted) return
  if (socket && (msg.type.startsWith('permission_') || msg.type === 'error') && !replyBinding(chatId, socket)) return
  if (socket && (msg.type === 'input_turn_start' || msg.type === 'input_turn_snapshot' || msg.type === 'user_message_replay')) {
    bindReplyTurn(chatId, msg, socket)
    return
  }
  const turn = replyTurns.get(chatId)
  // No turn snapshot on a legacy connection: retire the suspended text before processing output.
  if (turn && turn.socket !== socket && ![
    'connected', 'browser_activity', 'runtime_turn', 'permission_request', 'input_committed', 'session_title_updated',
  ].includes(msg.type)) discardReply(chatId)
  if (msg.type === 'stop_accepted' || (msg.type === 'permission_requests_snapshot' && msg.turnActive === false && turn)) {
    discardReply(chatId)
  }
  const runtime = getRuntimeState(chatId)
  const settled: string[] = []
  if (syncImPermissionState(chatId, msg, runtime, pendingPermissions, {
    submittingPermissions,
    requestSyncState: (id) => bridge.requestSyncState(id),
    onSettled: (id) => {
      const recipients = pendingPermissionRecipients.get(chatId)
      recipients?.delete(id)
      if (!recipients?.size) pendingPermissionRecipients.delete(chatId)
      settled.push(id)
    },
  })) {
    if (msg.type === 'error') await sendText(chatId, msg.message)
    for (const id of settled) await sendText(chatId, `权限请求 ${id} 已不再等待确认。`)
    return
  }

  switch (msg.type) {
    case 'connected':
      break

    case 'status':
      runtime.state = msg.state
      runtime.verb = typeof msg.verb === 'string' ? msg.verb : undefined
      break
    case 'content_start':
      if (msg.blockType === 'text') {
        runtime.state = 'streaming'
      }
      if (msg.blockType === 'tool_use') runtime.state = 'tool_executing'
      break
    case 'content_delta':
      if (typeof msg.text === 'string' && msg.text) getAiCardBuffer(chatId).append(msg.text)
      break
    case 'tool_use_complete':
      runtime.state = 'streaming'
      break
    case 'permission_request': {
      await sendPermissionRequest(chatId, msg)
      break
    }
    case 'message_complete':
      replyTurns.delete(chatId)
      runtime.state = 'idle'
      runtime.verb = undefined
      await finishAndResetDingTalkStreamingState({ aiCardBuffers, streamingCards, streamingCardText, finalize: () => flushToAiCard(chatId, '', true) }, chatId)
      break
    case 'error':
      if (isRuntimeGuideRejection(msg)) {
        if (turn && msg.code === 'STOP_TARGET_CHANGED') turn.stopping = false
        await sendText(chatId, `❌ ${msg.message}`)
        break
      }
      runtime.state = 'idle'
      runtime.verb = undefined
      discardReply(chatId)
      await sendText(chatId, `❌ ${msg.message}`)
      break
    case 'system_notification':
      if (msg.subtype === 'init' && msg.data && typeof msg.data === 'object') {
        const model = (msg.data as Record<string, unknown>).model
        if (typeof model === 'string' && model.trim()) runtime.model = model
      }
      break
  }
}

async function sendPermissionRequest(chatId: string, msg: ServerMessage): Promise<void> {
  const runtime = getRuntimeState(chatId)
  const set = pendingPermissions.get(chatId) ?? new Set<string>()
  const recipients = pendingPermissionRecipients.get(chatId) ?? new Map<string, string | null>()
  if (set.has(msg.requestId) && recipients.has(msg.requestId)) return
  set.add(msg.requestId)
  pendingPermissions.set(chatId, set)
  runtime.pendingPermissionCount = set.size
  runtime.state = 'permission_pending'
  const target = aiCardTargets.get(chatId)
  recipients.set(msg.requestId, target?.type === 'user' ? target.userId : null)
  pendingPermissionRecipients.set(chatId, recipients)
  await finishAndResetDingTalkStreamingState({ aiCardBuffers, streamingCards, streamingCardText, finalize: () => flushToAiCard(chatId, '', true) }, chatId)

  const requestText = formatPermissionRequest(msg.toolName, msg.input, msg.requestId)
  const instructions = formatPermissionInstructions(msg.requestId)
  const templateId = config.dingtalk.permissionCardTemplateId.trim()

  if (templateId && target) {
    const card = await aiCards.createForTarget(target, {
      cardTemplateId: templateId,
      outTrackId: `permission_${msg.requestInstanceId ?? msg.requestId}`,
      callbackRouteKey: DINGTALK_PERMISSION_CARD_CALLBACK_ROUTE,
      cardParamMap: buildDingTalkPermissionCardParams(msg.toolName, msg.input, msg.requestId),
    })
    if (card) {
      await sendText(chatId, `${requestText}\n\n已发送钉钉权限卡片；如果卡片不可见，也可以${instructions}`)
      return
    }
  }

  await sendText(chatId, `${requestText}\n\n${instructions}`)
}

async function handlePermissionDecision(chatId: string, decision: PermissionDecision): Promise<void> {
  const socket = bridge.getSessionSignal(chatId)
  const pending = socket && (socket.aborted || !matchesSocketBinding(socket, sessionStore.get(chatId)))
    ? undefined : pendingPermissions.get(chatId)
  const result = submitImPermissionDecision(chatId, decision, pending, submittingPermissions, bridge)
  await sendText(chatId, formatImPermissionSubmissionNotice(result, decision.requestId))
}

async function routeUserMessage(
  chatId: string,
  text: string,
  attachmentsOrLoader: AttachmentRef[] | (() => Promise<AttachmentRef[]>) = [],
  userId = chatId.replace(/^dingtalk:dm:/, ''),
): Promise<void> {
  const trimmed = text.trim()
  const hasAttachments = typeof attachmentsOrLoader === 'function' || attachmentsOrLoader.length > 0
  const stop = !hasAttachments && (trimmed === '/stop' || trimmed === '停止')
    ? prepareStop(bridge, sessionStore, chatId) : undefined
  const parsePermission = captureImPermissionCommands(pendingPermissions.get(chatId))
  return enqueue(chatId, async () => {
    if (!isAllowedUser('dingtalk', userId)) return
    const target = typeof attachmentsOrLoader === 'function' ? captureSessionBinding(chatId, bridge, sessionStore) : undefined
    const attachments = typeof attachmentsOrLoader === 'function' ? await attachmentsOrLoader() : attachmentsOrLoader
    if (!isAllowedUser('dingtalk', userId)) return
    target?.assertUnchanged()

    const decision = !hasAttachments ? parsePermission(trimmed) : null
    if (decision) return handlePermissionDecision(chatId, decision)

    if (!hasAttachments && await sessionSelectionController.handleInput(chatId, trimmed)) return

    const projectOutcome = !hasAttachments
      ? await projectSelectionController.handleInput(chatId, trimmed)
      : null
    if (projectOutcome) {
      const response = formatProjectSelectionOutcome(projectOutcome)
      if (response) await sendText(chatId, response)
      return
    }
    if (!hasAttachments && (trimmed === '/help' || trimmed === '帮助')) {
      await sendText(chatId, formatImHelp())
      return
    }
    if (!hasAttachments && (trimmed === '/status' || trimmed === '状态')) {
      await sendText(chatId, await buildStatusText(chatId))
      return
    }
    if (!hasAttachments && (trimmed === '/clear' || trimmed === '清空')) {
      const result = await ensureExistingSession(chatId)
      if (!isAllowedUser('dingtalk', userId)) return
      const notice = sessionCommandNotice(chatId, bridge, sessionStore, result)
      if (notice) {
        await sendText(chatId, notice)
        return
      }
      clearTransientChatState(chatId)
      if (!bridge.sendUserMessage(chatId, '/clear')) {
        await sendText(chatId, '⚠️ 无法发送 /clear，请先发送 /new 重新连接会话。')
        return
      }
      getRuntimeState(chatId).state = 'thinking'
      await sendText(chatId, '🧹 已清空当前会话上下文。')
      return
    }
    if (stop) {
      const turn = replyTurns.get(chatId)
      const { sent, notice } = await stop(ensureExistingSession, 'dingtalk', userId)
      if (sent && turn && turn.socket === bridge.getSessionSignal(chatId)) turn.stopping = true
      await sendText(chatId, sent ? `⏹ ${notice}` : notice)
      return
    }
    if (!hasAttachments && (trimmed === '/projects' || trimmed === '项目列表')) {
      await showProjectPicker(chatId)
      return
    }

    const ready = await ensureSession(chatId)
    if (!ready || !isAllowedUser('dingtalk', userId)) return
    const effectiveText = formatImPrompt(trimmed, hasAttachments, attachments.length)
    if (!effectiveText && attachments.length === 0) return
    ready.assertReady()
    const sent = bridge.sendUserMessage(chatId, effectiveText, attachments.length ? attachments : undefined)
    if (sent) {
      getRuntimeState(chatId).state = 'thinking'
    } else {
      await sendText(chatId, '⚠️ 消息发送失败，连接可能已断开。请发送 /new 重新开始。')
    }
  }, sendText)
}

async function handleRobotMessage(data: DingTalkRobotMessage): Promise<void> {
  if (!isDingTalkDirectMessage(data)) return

  const chatId = getDingTalkChatId(data)
  const userId = getDingTalkSenderId(data)
  const text = extractDingTalkText(data)
  const mediaCandidates = extractDingTalkAttachments(data)
  if (!chatId || !userId || (!text && mediaCandidates.length === 0)) return

  if (data.sessionWebhook) sessionWebhooks.set(chatId, data.sessionWebhook)

  const hasMedia = mediaCandidates.length > 0 || hasDingTalkMedia(data)
  if (!isAllowedUser('dingtalk', userId)) {
    const success = !hasMedia && tryPair(text, { userId, displayName: data.senderNick || 'DingTalk User' }, 'dingtalk')
    await sendText(
      chatId,
      success
        ? `✅ ${PAIRING_SUCCESS}`
        : `🔒 未授权。请先在 ${ECHOFLOW_PRODUCT_NAME} 桌面端完成钉钉扫码绑定，再生成 IM 配对码后发送给我。`,
    )
    return
  }

  aiCardTargets.set(chatId, { type: 'user', userId })
  await routeUserMessage(chatId, text, hasMedia ? () => collectAttachments(chatId, mediaCandidates) : [], userId)
}

async function handleCardCallback(raw: unknown): Promise<void> {
  const callback = parseDingTalkPermissionCardCallback(raw)
  if (!callback) return

  const { action, userId, outTrackId } = callback
  const chatId = getDingTalkChatId({ conversationType: '1', senderStaffId: userId })
  if (!chatId) return
  const recipient = pendingPermissionRecipients.get(chatId)?.get(action.requestId)
  const instance = imPermissionInstance(pendingPermissions.get(chatId), action.requestId)
  if (recipient !== userId || !isAllowedUser('dingtalk', userId)
    || outTrackId !== `permission_${instance ?? action.requestId}`) {
    console.warn('[DingTalk][Card] permission callback rejected')
    return
  }

  await handlePermissionDecision(chatId, action)
}

async function collectAttachments(
  chatId: string,
  candidates: ReturnType<typeof extractDingTalkAttachments>,
): Promise<AttachmentRef[]> {
  if (candidates.length === 0) return []
  const stored = sessionStore.get(chatId)
  const sessionId = stored?.sessionId ?? chatId
  let token: string
  try {
    token = await getAccessToken()
  } catch (err) {
    console.error('[DingTalk] access token for attachment download failed:', err)
    await sendText(chatId, '📎 附件下载授权失败，请稍后重试。')
    return []
  }

  const settled = await Promise.allSettled(
    candidates.map((candidate) =>
      media.downloadCandidate(candidate, sessionId, {
        clientId: config.dingtalk.clientId,
        accessToken: token,
      }),
    ),
  )
  const attachments: AttachmentRef[] = []
  let failures = 0
  for (const result of settled) {
    if (result.status === 'rejected') {
      failures += 1
      console.error('[DingTalk] media download failed:', result.reason)
      continue
    }
    const local = result.value
    const check = checkAttachmentLimit(local.kind, local.size, local.mimeType)
    if (check.ok === false) {
      await sendText(chatId, check.hint)
      continue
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
  }
  if (failures > 0) {
    await sendText(
      chatId,
      failures === candidates.length ? '📎 附件下载失败，请稍后重试。' : `📎 ${failures} 个附件下载失败，已跳过。`,
    )
  }
  return attachments
}

async function start(): Promise<void> {
  const client = new DWClient({
    clientId: config.dingtalk.clientId,
    clientSecret: config.dingtalk.clientSecret,
    endpoint: config.dingtalk.endpoint,
    autoReconnect: true,
    keepAlive: true,
  } as any)

  registerAdapterShutdown(async () => {
    for (const buffer of aiCardBuffers.values()) buffer.reset()
    aiCardBuffers.clear()
    streamingCards.clear()
    streamingCardText.clear()
    replyTurns.clear()
    bridge.destroy()
    dedup.destroy()
    await client.disconnect()
  })

  client.registerCallbackListener(TOPIC_ROBOT, async (res: any) => {
    const messageId = res.headers?.messageId
    if (messageId) {
      client.socketCallBackResponse(messageId, { success: true })
      if (!dedup.tryRecord(`header:${messageId}`)) return
    }

    const data = parseDingTalkPayload(res.data)
    if (!data) return
    if (data.msgId && !dedup.tryRecord(`body:${data.msgId}`)) return

    await adapterMigrationLifecycle.track(handleRobotMessage(data))
  })

  client.registerCallbackListener(TOPIC_CARD, async (res: any) => {
    const messageId = res.headers?.messageId
    if (messageId) {
      client.socketCallBackResponse(messageId, { success: true })
      if (!dedup.tryRecord(`card:${messageId}`)) return
    }

    await adapterMigrationLifecycle.track(handleCardCallback(res.data ?? res))
  })

  if (adapterMigrationLifecycle.isQuiescing) return
  await client.connect()
  reportChannelState('online')
  console.log(`[DingTalk] Stream connected. Server: ${config.serverUrl}`)

}

export function startDingTalkAdapter(): void {
  adapterMigrationLifecycle.track(start()).catch((err) => {
    console.error('[DingTalk] Fatal:', err instanceof Error ? err.message : err)
    process.exit(1)
  })
}

export { bridge, dedup, sessionStore, sessionSelectionController, handleServerMessage, getRuntimeState, clearTransientChatState, createSessionForChat, showProjectPicker, routeUserMessage, handleRobotMessage, prepareNewSession }
