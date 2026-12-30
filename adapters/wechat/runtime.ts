import { reportChannelState } from '../common/channel-state.js'
import type { WechatChannelStatus } from '../../src/server/services/remoteHostProtocol.js'
import { ProjectPicker, formatProjectPicker } from '../common/project-selection-router.js'
import { adapterMigrationLifecycle, registerAdapterShutdown } from '../common/migration-lifecycle.js'
import * as path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { WsBridge, isRuntimeGuideRejection, type ServerMessage, type AttachmentRef } from '../common/ws-bridge.js'
import { prepareStop } from '../common/chat-runtime.js'
import { MessageDedup } from '../common/message-dedup.js'
import { MessageBuffer } from '../common/message-buffer.js'
import { loadConfig } from '../common/config.js'
import { readProjectFile, transcodeMedia, type FilePayload } from './file-command.js'
import {
  formatImHelp,
  formatImPrompt,
  formatImStatus,
  formatPermissionRequest,
  splitMessage,
} from '../common/format.js'
import { formatPermissionInstructions } from '../common/permission.js'
import { sameSessionBinding, SessionStore, SessionStoreError, type SessionEntry } from '../common/session-store.js'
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
import { isAllowedUser, tryPair } from '../common/pairing.js'
import { buildWechatPairingNotice } from './pairing-notice.js'
import { AttachmentStore } from '../common/attachment/attachment-store.js'
import { checkAttachmentLimit } from '../common/attachment/attachment-limits.js'
import { WechatTypingController } from './typing.js'
import {
  createWechatClientId,
  extractWechatText,
  getWechatConfig,
  getWechatUpdates,
  sendWechatTyping,
  sendWechatItem,
  uploadWechatItem,
  type WechatMessageItem,
  WechatApiRejection,
  WECHAT_DEFAULT_BASE_URL,
  type WechatMessage,
} from './protocol.js'
import { collectWechatMediaCandidates, WechatMediaService } from './media.js'
import { WechatSpeech } from './speech.js'
import { analyzeVideos } from './video-analysis.js'

import {
  createBatch, describeDelivery, describePending, needsFileConfirmation, textItems, WechatDeliveryJournal, type WechatBatch,
} from './delivery.js'
import { loadWechatUpload, WechatOutput } from './outbound.js'
import { incomingKey, WechatInbox } from './inbox.js'

const GET_UPDATES_TIMEOUT_MS = 35_000

const config = loadConfig()
if (!config.wechat.botToken || !config.wechat.accountId) {
  console.error('[WeChat] Missing QR-bound account. Bind WeChat in Desktop Settings > IM.')
  process.exit(1)
}

const baseUrl = config.wechat.baseUrl || WECHAT_DEFAULT_BASE_URL
const accountId = config.wechat.accountId
const botToken = config.wechat.botToken
const journal = new WechatDeliveryJournal(accountId)
const bridge = new WsBridge(config.serverUrl, 'wechat', undefined, {
  onDisconnect(chatId) {
    speech.clear(chatId)
    videoJobs.get(chatId)?.abort()
    typingController.stop(chatId)
    typingTickets.delete(chatId)
    const state = getRuntimeState(chatId)
    const reply = blockBuffers.get(chatId)
    if (reply) {
      blockBuffers.delete(chatId)
      const text = reply.buffer.takePending()
      const { turnIds, output, bound, batch } = reply
      if (!state.stopping && turnIds?.length && turnIds === state.turnIds &&
          batch.sessionId && batch.sessionId === bridge.getSessionId(chatId)) {
        state.interrupted = { text, turnIds, output, bound, sessionId: batch.sessionId }
      }
    }
    state.turnIds = undefined
    if (!state.pendingPermissionCount) state.state = 'idle'
    state.verb = undefined
  },
})
const dedup = new MessageDedup()
const sessionStore = new SessionStore(undefined, { platform: 'wechat', accountId })
const { httpClient, defaultWorkDir, enqueue } = createAdapterClient(config, config.wechat)
const attachmentStore = new AttachmentStore()
const media = new WechatMediaService(attachmentStore)
const pendingProjectSelection = new ProjectPicker(httpClient)
const runtimeStates = new Map<string, ChatRuntimeState>()
const blockBuffers = new Map<string, {
  buffer: MessageBuffer
  batch: WechatBatch
  current: () => boolean
  bound: () => boolean
  output: WechatOutput
  turnIds?: string[]
}>()
const contextTokens = new Map<string, string>()
const typingTickets = new Map<string, string>()
const pendingPermissions = new Map<string, Set<string>>()
const permissionNotices = new Map<string, Map<string, WechatBatch>>()
const sending = new Set<string>()
type FileTasks = {
  background: (job: Promise<void>) => void
  inboxKey?: string
}
type FileTransfer = {
  controller: AbortController
  signal: AbortSignal
  batch: WechatBatch
  upload: NonNullable<Awaited<ReturnType<typeof loadWechatUpload>>>
  current: () => boolean
}
const transfers = new Map<string, FileTransfer>()

function describeTransfer(transfer: FileTransfer) {
  const stage = {
    preparing: '正在准备文件',
    transcode: '正在转码',
    ticket: '正在获取上传凭证',
    upload: `正在上传 ${transfer.upload.buffer.length} 字节`,
    receipt: '上传完成，等待投递回执',
  }[transfer.batch.transferStage ?? 'preparing']
  return `微信投递批次 ${transfer.batch.id}\n${stage}。可发送 /cancel 停止等待，已提交的消息无法撤回。`
}
const videoJobs = new Map<string, AbortController>()
const speech = new WechatSpeech(sessionId, chat => isAllowedUser('wechat', chat), sendText, sendSpeech)
const submittingPermissions = new Map<string, Set<string>>()
const typingController = new WechatTypingController(sendTypingIndicator)

const inbound = new Set<Promise<void>>()
const channel: WechatChannelStatus = { state: 'connecting' }

function reportChannel(change: Partial<WechatChannelStatus>) {
  if (adapterMigrationLifecycle.isQuiescing) return
  const previous = JSON.stringify(channel)
  Object.assign(channel, change)
  reportChannelState(channel.state, channel)
  if (previous !== JSON.stringify(channel)) console.log(JSON.stringify({ type: 'wechat_channel', ...channel }))
}

const sessionSelectionController = new SessionSelectionController({
  httpClient,
  bridge,
  sessionStore,
  sendNotice: async (chatId, text) => { await sendText(chatId, text) },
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
  stopping?: boolean
  turnIds?: string[]
  interrupted?: { text: string; turnIds: string[]; output: WechatOutput; bound: () => boolean; sessionId: string }
}

function getRuntimeState(chatId: string): ChatRuntimeState {
  let state = runtimeStates.get(chatId)
  if (!state) {
    state = { state: 'idle', pendingPermissionCount: 0 }
    runtimeStates.set(chatId, state)
  }
  return state
}

async function sendItem(chatId: string, clientId: string, item: WechatMessageItem, current = () => true, signal?: AbortSignal): Promise<void> {
  const contextToken = contextTokens.get(chatId)
  const params = { baseUrl, token: botToken, to: chatId, clientId, item, signal }
  try {
    await sendWechatItem({ ...params, contextToken })
  } catch (err) {
    if (!contextToken || !(err instanceof WechatApiRejection) || ![-14, 40001].includes(err.code)) throw err
    if (!current()) return
    if (contextTokens.get(chatId) === contextToken) contextTokens.delete(chatId)
    await sendWechatItem(params)
  }
  reportChannel({ sentAt: Date.now() })
}

// Commands and delivery reports never replace the reply they describe.
async function sendText(chatId: string, text: string, current = () => true): Promise<void> {
  for (const chunk of splitMessage(text, 3500)) {
    if (!current()) return
    await sendItem(chatId, createWechatClientId(), { type: 1, text_item: { text: chunk } }, current)
  }
}

function sessionId(chatId: string): string | null {
  return sessionStore.get(chatId)?.sessionId ?? null
}

async function sendSpeech(chatId: string, audio: Buffer, signal: AbortSignal, current: () => boolean) {
  const message = await uploadWechatItem({ baseUrl, token: botToken, to: chatId, signal }, 'file', 'speech.wav', audio)
  if (!current()) return
  const clientId = createWechatClientId()
  const batch = createBatch(sessionId(chatId), [{ clientId, state: 'unknown' }])
  journal.save(chatId, batch)
  sending.add(batch.id)
  try {
    await sendItem(chatId, clientId, message, current, signal)
    if (!current()) return
    batch.items[0]!.state = 'confirmed'
  } catch (error) {
    if (current() && error instanceof WechatApiRejection) {
      batch.items[0]!.state = 'skipped'
      journal.save(chatId, batch)
    }
    throw error
  } finally {
    sending.delete(batch.id)
  }
  journal.save(chatId, batch)
}

async function deliverBatch(chatId: string, batch: WechatBatch, selected?: number, current = () => true,
  transfer?: FileTransfer): Promise<void> {
  if (sending.has(batch.id) || batch.closed) return
  sending.add(batch.id)
  try {
    for (const [index, item] of batch.items.entries()) {
      if (selected !== undefined && selected !== index + 1) continue
      if (!current() || batch.closed || batch.sessionId !== sessionId(chatId)) return
      if (item.state === 'confirmed' || item.state === 'skipped') continue
      if (item.state === 'unknown') {
        if (batch.requestId) return
        continue
      }
      const payload = item.payload
      if (!payload) return
      let message: WechatMessageItem
      if (payload.kind === 'text') {
        message = { type: 1, text_item: { text: payload.text } }
      } else {
        // Only the original live reply can establish the identity of a local file.
        if (needsFileConfirmation(item) && blockBuffers.get(chatId)?.batch !== batch) continue
        const root = httpClient.resolveAllowedProjectPath(sessionStore.get(chatId)?.workDir)
        if (!root) return
        const upload = payload.mode ? transfer?.upload : await loadWechatUpload(payload, root)
          .catch(error => error instanceof TypeError ? null : undefined)
        if (!current()) return
        // A read error cannot disprove a pinned digest. Keep the original item for manual retry.
        if (upload === undefined && !payload.mode && payload.digest) continue
        delete item.uploadFailure
        if (!upload) {
          item.state = 'skipped'
          delete item.payload
          journal.save(chatId, batch)
          continue
        }
        let uploading = false
        if (transfer) batch.transferStage = 'ticket'
        // Pin the file bytes before requesting a ticket. Inline images are already stored in full.
        if (transfer || payload.digest) journal.save(chatId, batch)
        try {
          message = await uploadWechatItem({
            baseUrl, token: botToken, to: chatId, signal: transfer?.signal,
            onUpload: () => {
              if (!current()) throw Error('Inactive transfer')
              uploading = true
              if (transfer) {
                batch.transferStage = 'upload'
                journal.save(chatId, batch)
              }
            },
          }, upload.kind, upload.name, upload.buffer)
        } catch (error) {
          if (!current() || batch.closed) return
          const timeout = error instanceof Error && error.name === 'TimeoutError'
          const stage = uploading ? 'upload' : 'ticket'
          if (transfer) batch.transferReason = timeout ? 'timeout' : stage
          else item.uploadFailure = { stage, timeout }
          // Upload staging never sends a chat message.
          item.state = 'prepared'
          journal.save(chatId, batch)
          continue
        }
      }
      if (!current() || batch.closed || sessionId(chatId) !== batch.sessionId) return
      // Commit the unknown outcome before calling sendmessage. A crash or a
      // failed receipt write must never make this item look safe to replay.
      item.state = 'unknown'
      delete item.payload
      if (transfer) batch.transferStage = 'receipt'
      journal.save(chatId, batch)
      try {
        await sendItem(chatId, item.clientId, message, current, transfer?.signal)
        if (!current() || batch.closed) return
        item.state = 'confirmed'
        if (transfer) delete batch.transferStage
      } catch (error) {
        if (!current() || batch.closed) return
        if (error instanceof WechatApiRejection) {
          if (transfer) batch.transferReason = 'rejected'
          item.state = 'rejected'
          item.payload = payload
          journal.save(chatId, batch)
        } else if (transfer) {
          batch.transferReason = error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'unknown'
          journal.save(chatId, batch)
        }
        if (batch.requestId) throw error
        continue
      }
      journal.save(chatId, batch)
    }
  } finally {
    sending.delete(batch.id)
  }
}

async function startFileTransfer(chatId: string, payload: FilePayload, tasks: FileTasks, retry?: WechatBatch) {
  const previous = transfers.get(chatId)
  if (previous?.current()) return sendText(chatId, '正在发送文件。可发送 /delivery 查询进度，或 /cancel 取消。')
  previous?.controller.abort()
  const session = sessionStore.get(chatId)
  if (!session?.workDir || (retry && retry.sessionId !== session.sessionId)) {
    return sendText(chatId, '请先用 /new 选择当前项目。')
  }
  const root = httpClient.resolveAllowedProjectPath(session.workDir)
  if (!root) return sendText(chatId, '当前项目不在允许访问的范围内。')
  const upload = await readProjectFile(payload, root)
  if (typeof upload === 'string') return sendText(chatId, upload)
  const batch = retry ?? createBatch(session.sessionId, [{ clientId: createWechatClientId(), state: 'prepared', payload }])
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, adapterMigrationLifecycle.signal, AbortSignal.timeout(90_000)])
  const bound = () => {
    const active = sessionStore.get(chatId)
    return isAllowedUser('wechat', chatId) && sameSessionBinding(active, session) &&
      httpClient.resolveAllowedProjectPath(active?.workDir) === root
  }
  if (!bound() || signal.aborted) return
  if (transfers.has(chatId) || sending.has(batch.id)) return sendText(chatId, '正在发送文件。请用 /delivery 查询进度。')
  const current = (): boolean => transfers.get(chatId) === transfer && !signal.aborted && bound()
  const transfer: FileTransfer = { controller, signal, batch, upload, current }
  batch.inboxKey = tasks.inboxKey
  batch.items[0]!.state = 'prepared'
  batch.transferStage = 'preparing'
  delete batch.transferReason
  journal.save(chatId, batch)
  transfers.set(chatId, transfer)
  const notify = (text: string) => sendItem(chatId, createWechatClientId(), { type: 1, text_item: { text } }, current, signal)
  const prepare = (text: string) => notify(`微信投递批次 ${batch.id}\n${text}，可发送 /delivery 查询进度，或 /cancel 取消。`)
  const abort = () => {
    if (transfers.get(chatId) !== transfer) return
    transfers.delete(chatId)
    if (batch.items[0]?.state === 'confirmed' || batch.transferReason) return
    batch.transferReason = signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled'
    try {
      journal.save(chatId, batch)
    } catch {
      console.warn('[WeChat] 无法记录文件发送中断原因。')
    }
  }
  signal.addEventListener('abort', abort, { once: true })
  const run = async () => {
    try {
      if (payload.mode === 'transcode') {
        await prepare('准备转码')
        if (!current()) return
        batch.transferStage = 'transcode'
        journal.save(chatId, batch)
        const video = upload.kind === 'video'
        const converted = await transcodeMedia(upload.buffer, video, signal)
        if (!current()) return
        batch.transferStage = 'preparing'
        journal.save(chatId, batch)
        if (converted) transfer.upload = { ...upload, name: video ? 'video.mp4' : 'audio.mp3', buffer: converted }
        else await notify('未找到 FFmpeg 或转码失败，将发送原文件。')
      }
      if (!current()) return
      await prepare(`准备上传 ${transfer.upload.buffer.length} 字节`)
      if (current()) await deliverBatch(chatId, batch, 1, current, transfer)
      if (current()) await notify(describeDelivery(batch))
    } catch (error) {
      if (current() && !batch.transferReason && batch.items[0]?.state === 'prepared') {
        batch.transferReason = error instanceof Error && error.name === 'TimeoutError'
          ? 'timeout' : batch.transferStage === 'preparing' ? 'notice' : 'processing'
        journal.save(chatId, batch)
        await notify(describeDelivery(batch))
      }
    } finally {
      signal.removeEventListener('abort', abort)
      if (transfers.get(chatId) === transfer) transfers.delete(chatId)
      if (signal.reason?.name === 'TimeoutError' && batch.transferReason === 'timeout' && !transfers.has(chatId) && bound()) {
        await sendText(chatId, `文件发送超时。请用 /delivery ${batch.id} 核对投递结果。`)
      }
    }
  }
  tasks.background(run().catch(() => {
    console.warn('[WeChat] 文件投递状态通知失败。')
  }))
}

function busyDelivery(chatId: string, batch: WechatBatch): boolean {
  return sending.has(batch.id) || blockBuffers.get(chatId)?.batch.id === batch.id ||
    transfers.get(chatId)?.batch.id === batch.id
}

function deliveryBinding(chatId: string, owner?: string | null) {
  const session = sessionStore.get(chatId)
  const target = owner ?? session?.sessionId ?? null
  const root = httpClient.resolveAllowedProjectPath(session?.workDir)
  const current = () => {
    if (owner && bridge.getSessionId(chatId) !== owner) return false
    const active = sessionStore.get(chatId)
    return isAllowedUser('wechat', chatId) && (active?.sessionId ?? null) === target &&
      sameSessionBinding(active, session) && httpClient.resolveAllowedProjectPath(active?.workDir) === root
  }
  return { target, root, current }
}

function currentPermissions(chatId: string) {
  const socket = bridge.getSessionSignal(chatId)
  if (socket && (socket.aborted || !matchesSocketBinding(socket, sessionStore.get(chatId)))) return
  return pendingPermissions.get(chatId)
}

function reviewDelivery(chatId: string, batches: WechatBatch[], args: string[]): string {
  const [id, number, result] = args
  const usage = '请发送 /delivery mark <批次> <编号> received（已收到）或 missing（未收到）。'
  if (args.length !== 3 || !id || !number || !/^[1-9]\d*$/.test(number) ||
    (result !== 'received' && result !== 'missing')) return usage
  const batch = batches.find(entry => entry.id === id)
  if (!batch) return '当前会话暂无对应的投递记录。'
  const item = batch.items[Number(number) - 1]
  if (!item) return usage
  if (busyDelivery(chatId, batch)) {
    const active = transfers.get(chatId)
    if (active?.current() && active.batch.id === id) return describeTransfer(active)
    return '该批次正在发送，请结束后再核对。'
  }
  if (item.state !== 'unknown') return '只可核对缺少平台回执的未知项。'
  if (item.manualReview) return '此项已有人工结论，已保留原记录。\n' + describeDelivery(batch)
  item.manualReview = result
  journal.save(chatId, batch, 'review')
  if (batch.requestId) {
    const notices = permissionNotices.get(chatId)
    if (notices?.get(batch.requestId)?.id === id) notices.set(batch.requestId, batch)
  }
  return describeDelivery(batch)
}

async function deliveryCommand(chatId: string, input: string, tasks: FileTasks): Promise<boolean> {
  const file = /^\/(send|transcode|cancel)(?:\s+(.+))?$/i.exec(input)
  if (file) {
    const mode = file[1]!.toLowerCase()
    if (mode === 'cancel') {
      const video = videoJobs.get(chatId)
      const speaking = speech.cancel(chatId)
      video?.abort()
      const active = transfers.get(chatId)
      if (!active && !video && !speaking) return false
      const batchId = active?.current() ? active.batch.id : undefined
      active?.controller.abort()
      const message = video || speaking ? '已取消媒体处理。' : '已停止本次发送。'
      await sendText(chatId, message + (batchId ? `请用 /delivery ${batchId} 核对投递结果。` : '已提交的消息请用 /delivery 核对。'))
    } else if (file[2]) {
      await startFileTransfer(chatId, { kind: 'media', source: file[2], image: false, mode: mode === 'send' ? 'send' : 'transcode' }, tasks)
    } else await sendText(chatId, '请发送 /send <项目文件路径> 或 /transcode <音视频路径>。')
    return true
  }
  const match = /^\/(delivery|retry|channel)(?:\s+([\s\S]*))?$/i.exec(input)
  if (!match) return false
  const command = match[1]!.toLowerCase()
  const args = (match[2] ?? '').split(/\s+/)
  const [id, number, extra] = args
  const { target, root, current } = deliveryBinding(chatId)
  const reply = (text: string) => sendText(chatId, text, current)
  if (target !== null && !root) {
    const status = command === 'channel' ? '微信通道在线。' : ''
    await reply(status + '当前项目不在允许访问的范围内。')
    return true
  }
  const batches = journal.list(chatId, target)
  if (command === 'delivery' && id === 'pending') {
    if (extra || (number && !/^[1-9]\d*$/.test(number))) {
      await reply('页码无效，请发送 /delivery pending [页码]，从 1 开始。')
      return true
    }
    await reply(describePending(batches.filter(batch => !busyDelivery(chatId, batch)), Number(number ?? 1)))
    return true
  }
  if (command === 'delivery' && id === 'mark') {
    await reply(reviewDelivery(chatId, batches, args.slice(1)))
    return true
  }
  const active = transfers.get(chatId)
  const transfer = active?.current() && (!id || active.batch.id === id) ? active : undefined
  let batch = transfer?.batch ?? (id ? batches.find(entry => entry.id === id) : batches[0])
  const report = () => {
    if (transfer && !transfer.batch.transferReason && transfer.batch.items[0]?.state !== 'confirmed') {
      return describeTransfer(transfer)
    }
    if (!batch) return '暂无投递记录。'
    const activeReply = !transfer && !batch.transferStage && !batch.requestId && busyDelivery(chatId, batch)
    return describeDelivery(batch, activeReply)
  }
  if (command === 'channel') {
    const connection = bridge.isSessionOpen(chatId) ? '已连接' : '未连接'
    await reply(`微信通道在线，当前会话${connection}。待审批 ${pendingPermissions.get(chatId)?.size ?? 0} 项。\n` +
      report())
    return true
  }
  if (!batch) {
    await reply('当前会话暂无对应的投递记录。')
    return true
  }
  if (command === 'retry') {
    if (busyDelivery(chatId, batch)) {
      await reply(transfer ? '正在发送文件。' + report() : '该批次正在发送，请结束后再查询。')
      return true
    }
    if (extra || (number && (!/^[1-9]\d*$/.test(number) || Number(number) > batch.items.length))) {
      await reply('请发送 /retry <批次> [单项编号]，可用 /delivery 查询。')
      return true
    }
    const first = batch.items[0]
    const payload = first?.payload
    if (payload?.kind === 'media' && payload.mode && batch.items.length === 1 &&
      (first?.state === 'prepared' || first?.state === 'rejected')) {
      await startFileTransfer(chatId, payload, tasks, batch)
      return true
    }
    if (batch.requestId) {
      const requestId = batch.requestId
      const active = permissionNotices.get(chatId)?.get(requestId)
      if (!active || active.id !== batch.id || !currentPermissions(chatId)?.has(requestId) ||
        submittingPermissions.get(chatId)?.has(requestId) || active.items.some(item => item.state === 'unknown')) {
        await reply('审批投递状态待核对，请先查看当前会话。')
        return true
      }
      batch = active
    }
    try {
      await deliverBatch(chatId, batch, number ? Number(number) : undefined, current)
    } catch {
      // Re-read the persisted result, including a rejection or unknown send.
    }
    batch = journal.list(chatId, target).find(entry => entry.id === batch?.id)
  }
  await reply(batch ? report() : '该批次已结束。')
  return true
}

function getBlockBuffer(chatId: string, owner: string | null, resumedOutput?: WechatOutput): MessageBuffer {
  const existing = blockBuffers.get(chatId)
  if (existing && (!owner || existing.batch.sessionId === owner)) return existing.buffer
  existing?.buffer.reset()
  const output = resumedOutput ?? new WechatOutput()
  const { target, root, current: bound } = deliveryBinding(chatId, owner)
  const batch = createBatch(target, [])
  const current = () => blockBuffers.get(chatId)?.buffer === buffer && bound()
  const buffer: MessageBuffer = new MessageBuffer(async (text, complete) => {
    if (!current() || (target !== null && !root)) return
    const additions = output.take(text, complete)
    if (!additions.length) return
    const first = batch.items.length
    for (const item of additions) {
      if (item.payload?.kind === 'text' && !getRuntimeState(chatId).stopping) speech.append(chatId, item.payload.text)
    }
    batch.items.push(...additions)
    journal.save(chatId, batch)
    // Pin the whole flush before an earlier item can stall. Keep only digests between reads.
    if (root && additions.some((item, index) => index > 0 && needsFileConfirmation(item))) {
      for (const item of additions) {
        if (item.payload?.kind !== 'media' || !needsFileConfirmation(item)) continue
        const ready = await loadWechatUpload(item.payload, root).then(Boolean, () => false)
        if (!current()) return
        if (!ready) {
          item.state = 'skipped'
          delete item.payload
        }
      }
      journal.save(chatId, batch)
    }
    // Later stream flushes must not implicitly retry an earlier rejected part.
    for (let index = first; index < batch.items.length; index++) {
      await deliverBatch(chatId, batch, index + 1, current)
    }
    if (!complete && current() && additions.some(item => item.state !== 'confirmed')) {
      await sendText(chatId, describeDelivery(batch, true), current)
    }
  }, 3000, 200, { flushEmptyOnComplete: true })
  blockBuffers.set(chatId, { buffer, batch, current, output, bound, turnIds: getRuntimeState(chatId).turnIds })
  return buffer
}

async function sendTypingIndicator(chatId: string, status: 'typing' | 'cancel'): Promise<void> {
  try {
    const typingTicket = await getTypingTicket(chatId, status)
    if (!typingTicket) return
    await sendWechatTyping({
      baseUrl,
      token: botToken,
      ilinkUserId: chatId,
      typingTicket,
      status,
    })
  } catch (err) {
    typingTickets.delete(chatId)
    if (status === 'typing') {
      try {
        const typingTicket = await getTypingTicket(chatId, status)
        if (!typingTicket) return
        await sendWechatTyping({
          baseUrl,
          token: botToken,
          ilinkUserId: chatId,
          typingTicket,
          status,
        })
        return
      } catch {
        // Fall through to the warning below with the original error.
      }
    }
    console.warn('[WeChat] sendTyping failed:', err instanceof Error ? err.message : err)
  }
}

async function getTypingTicket(chatId: string, status: 'typing' | 'cancel'): Promise<string | null> {
  let typingTicket = typingTickets.get(chatId)
  if (!typingTicket && status === 'typing') {
    const configResp = await getWechatConfig({
      baseUrl,
      token: botToken,
      ilinkUserId: chatId,
      contextToken: contextTokens.get(chatId),
    })
    if (typeof configResp.ret === 'number' && configResp.ret !== 0) {
      throw new Error(`getconfig returned ${configResp.ret}: ${configResp.errmsg ?? ''}`)
    }
    typingTicket = configResp.typing_ticket
    if (typingTicket) typingTickets.set(chatId, typingTicket)
  }
  return typingTicket || null
}

// An interrupted turn can end with idle or a snapshot instead of message_complete.
function discardStoppedReply(chatId: string, runtime: ChatRuntimeState): void {
  if (!runtime.stopping) return
  runtime.stopping = false
  runtime.turnIds = undefined
  runtime.interrupted = undefined
  blockBuffers.get(chatId)?.buffer.reset()
  blockBuffers.delete(chatId)
}

function clearTransientChatState(chatId: string): void {
  speech.clear(chatId)
  videoJobs.get(chatId)?.abort()
  transfers.get(chatId)?.controller.abort()
  blockBuffers.get(chatId)?.buffer.reset()
  blockBuffers.delete(chatId)
  pendingPermissions.delete(chatId)
  for (const batch of permissionNotices.get(chatId)?.values() ?? []) {
    if (batch.sessionId === null) journal.close(chatId, batch)
    else batch.closed = true
  }
  permissionNotices.delete(chatId)
  submittingPermissions.delete(chatId)
  typingController.stop(chatId)
  const runtime = getRuntimeState(chatId)
  runtime.state = 'idle'
  runtime.verb = undefined
  runtime.pendingPermissionCount = 0
  runtime.stopping = false
  runtime.turnIds = undefined
  runtime.interrupted = undefined
}

function enqueueWechat(chatId: string, task: () => Promise<void>, begin: () => void): Promise<void> {
  let handled = false
  const operation = enqueue(chatId, async () => {
    begin()
    try {
      await task()
      handled = true
    } catch (err) {
      typingController.stop(chatId)
      const message = err instanceof Error ? err.message : String(err)
      console.error(`[WeChat] Failed to handle message for ${redactChatId(chatId)}:`, err)
      try {
        await sendText(chatId, `处理消息失败：${message}`)
        handled = true
      } catch (sendErr) {
        console.error(`[WeChat] Failed to report message handling error for ${redactChatId(chatId)}:`, sendErr)
      }
    }
  })
  inbound.add(operation)
  const settled = () => { inbound.delete(operation) }
  void operation.then(settled, settled)
  return operation.then(() => {
    if (!handled) throw Error('微信消息未完成处理。')
  })
}

async function ensureExistingSession(chatId: string): Promise<SessionRestoreResult> {
  return await restoreStoredSessionBinding({
    chatId,
    bridge,
    sessionStore,
    httpClient,
    onServerMessage: (msg) => handleServerMessage(chatId, msg),
    logPrefix: '[WeChat]',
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
    // Keep IM status best-effort.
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
    // Keep IM status best-effort.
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

async function ensureSession(chatId: string): Promise<SessionBinding | false> {
  const result = await ensureExistingSession(chatId)
  if (result.status === 'restored') return captureSessionBinding(chatId, bridge, sessionStore, result)
  if (result.status === 'unavailable') {
    await sendText(chatId, sessionRestoreNotice(result))
    return false
  }

  const workDir = defaultWorkDir
  if (workDir) return await openSessionForChat(chatId, workDir, null)

  await showProjectPicker(chatId)
  return false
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
      await sendText(chatId, '连接服务器超时，请重试。')
      return false
    }
    target.assertReady()
    return target
  } catch (err) {
    await sendText(chatId, `无法创建会话: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

async function showProjectPicker(chatId: string): Promise<void> {
  sessionSelectionController.clear(chatId)
  try {
    const scope = await pendingProjectSelection.list(chatId)
    await sendText(chatId, formatProjectPicker(scope, defaultWorkDir))
  } catch (err) {
    await sendText(chatId, `无法获取项目列表: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function startNewSession(chatId: string, query?: string): Promise<void> {
  sessionSelectionController.clear(chatId)
  const previous = sessionStore.get(chatId)
  const project = query
    ? await pendingProjectSelection.select(chatId, query, text => sendText(chatId, text))
    : null
  if (query && !project) return

  sessionStore.delete(chatId, previous)
  bridge.resetSession(chatId)
  clearTransientChatState(chatId)
  pendingProjectSelection.delete(chatId)

  const workDir = project?.realPath ?? defaultWorkDir
  if (!workDir) return showProjectPicker(chatId)
  if (await createSessionForChat(chatId, workDir, null)) {
    const message = project
      ? `已新建会话：${project.projectName}${project.branch ? ` (${project.branch})` : ''}`
      : '已新建会话，可以开始对话了。'
    await sendText(chatId, message)
  }
}

async function handleServerMessage(chatId: string, msg: ServerMessage): Promise<void> {
  const signal = bridge.getSessionSignal(chatId)
  if (signal?.aborted) return
  const snapshot = msg.type === 'permission_requests_snapshot'
  const owner = bridge.getSessionId(chatId)
  if (owner) {
    const binding = sessionStore.get(chatId)
    if (owner !== binding?.sessionId || !matchesSocketBinding(signal, binding)) return
  }
  const runtime = getRuntimeState(chatId)
  const interrupted = runtime.interrupted
  // Only connection metadata and replayed approvals can precede the turn snapshot.
  if (interrupted && ![
    'connected', 'browser_activity', 'runtime_turn', 'permission_request', 'input_committed', 'session_title_updated',
  ].includes(msg.type)) {
    runtime.interrupted = undefined
  }
  const settled: string[] = []
  if (syncImPermissionState(chatId, msg, runtime, pendingPermissions, {
    submittingPermissions,
    requestSyncState: (id) => bridge.requestSyncState(id),
    onToolSnapshot: pending => journal.reconcileApprovals(chatId, owner ?? sessionId(chatId), pending),
    onSettled: (id) => {
      const notices = permissionNotices.get(chatId)
      const batch = notices?.get(id)
      if (batch && (snapshot || batch.items.some(item => item.manualReview))) batch.closed = true
      else if (batch) journal.close(chatId, batch)
      notices?.delete(id)
      if (!notices?.size) permissionNotices.delete(chatId)
      settled.push(id)
    },
  })) {
    if (snapshot && msg.turnActive === false) discardStoppedReply(chatId, runtime)
    if (msg.type === 'error') await sendText(chatId, msg.message)
    for (const id of settled) await sendText(chatId, `权限请求 ${id} 已不再等待确认。`)
    return
  }

  switch (msg.type) {
    case 'connected':
      break

    case 'input_turn_start':
    case 'input_turn_snapshot':
    case 'user_message_replay': {
      if (msg.type === 'input_turn_start') discardStoppedReply(chatId, runtime)
      if (msg.type === 'user_message_replay' && runtime.turnIds?.includes(msg.messageUuid)) break
      const ids: string[] = msg.type === 'user_message_replay'
        ? (msg.messageUuid ? [msg.messageUuid] : []) : msg.messageUuids
      const matches = (previous?: string[]) => previous !== undefined && previous.length === ids.length &&
        ids.every((id, i) => id === previous[i])
      if (!matches(runtime.turnIds)) runtime.turnIds = ids
      // A reconnect never reopens the old delivery batch. Only the parser and
      // unflushed deltas can continue after the server confirms the whole turn.
      if (msg.type === 'input_turn_snapshot' && interrupted && matches(interrupted.turnIds) &&
          !runtime.stopping && bridge.getSessionId(chatId) === interrupted.sessionId && interrupted.bound()) {
        const buffer = getBlockBuffer(chatId, owner, interrupted.output)
        if (interrupted.text) buffer.append(interrupted.text)
      }
      break
    }

    case 'status':
      runtime.state = msg.state
      runtime.verb = typeof msg.verb === 'string' ? msg.verb : undefined
      if (msg.state === 'thinking' || msg.state === 'tool_executing') {
        typingController.start(chatId)
      } else if (msg.state === 'idle') {
        discardStoppedReply(chatId, runtime)
        typingController.stop(chatId)
      }
      break
    case 'content_start':
      if (msg.blockType === 'text') {
        runtime.state = 'streaming'
      } else if (msg.blockType === 'tool_use') {
        runtime.state = 'tool_executing'
        runtime.verb = typeof msg.toolName === 'string' ? msg.toolName : runtime.verb
        typingController.start(chatId)
      }
      break
    case 'content_delta':
      if (typeof msg.text === 'string' && msg.text) {
        getBlockBuffer(chatId, owner).append(msg.text)
      }
      break
    case 'tool_use_complete':
      runtime.state = 'tool_executing'
      runtime.verb = typeof msg.toolName === 'string' ? msg.toolName : runtime.verb
      typingController.start(chatId)
      break
    case 'tool_result':
      runtime.state = 'thinking'
      runtime.verb = undefined
      typingController.start(chatId)
      break
    case 'permission_request': {
      const { requestId, requestInstanceId } = msg
      if (submittingPermissions.get(chatId)?.has(requestId)) break
      // A snapshot establishes pending ownership, but says nothing about WeChat delivery.
      const notices = permissionNotices.get(chatId) ?? new Map<string, WechatBatch>()
      const { target: session, current } = deliveryBinding(chatId, owner)
      const cached = notices.get(requestId)
      const previous = cached?.sessionId === session && cached.requestInstanceId === requestInstanceId
        ? cached
        : journal.list(chatId, session).find(entry =>
          entry.requestId === requestId && entry.requestInstanceId === requestInstanceId)
      const notice = previous ?? createBatch(session, textItems(
        `${formatPermissionRequest(msg.toolName, msg.input, requestId)}\n\n${formatPermissionInstructions(requestId)}`,
      ), requestId, requestInstanceId)
      notices.set(requestId, notice)
      permissionNotices.set(chatId, notices)
      const pending = pendingPermissions.get(chatId) ?? new Set<string>()
      pending.add(requestId)
      pendingPermissions.set(chatId, pending)
      runtime.pendingPermissionCount = pending.size
      runtime.state = 'permission_pending'
      typingController.stop(chatId)
      if (!previous) journal.save(chatId, notice)
      await deliverBatch(chatId, notice, undefined, () =>
        permissionNotices.get(chatId)?.get(requestId) === notice &&
        !submittingPermissions.get(chatId)?.has(requestId) && current())
      break
    }
    case 'message_complete': {
      runtime.turnIds = undefined
      runtime.state = 'idle'
      runtime.verb = undefined
      typingController.stop(chatId)
      const reply = blockBuffers.get(chatId)
      await reply?.buffer.complete()
      // An early flush can leave no text for the final buffer callback.
      if (reply?.batch.revision && reply.batch.items.some(item => item.state !== 'confirmed')) {
        await sendText(chatId, describeDelivery(reply.batch), reply.current).catch(() => {
          console.warn('[WeChat] 回复投递状态通知失败。')
        })
      }
      if (blockBuffers.get(chatId) !== reply) break
      if (reply && !runtime.stopping) speech.finish(chatId)
      runtime.stopping = false
      blockBuffers.delete(chatId)
      break
    }
    case 'error':
      if (isRuntimeGuideRejection(msg)) {
        await sendText(chatId, `错误: ${msg.message}`)
        break
      }
      speech.cancel(chatId)
      runtime.turnIds = undefined
      runtime.stopping = false
      runtime.state = 'idle'
      runtime.verb = undefined
      typingController.stop(chatId)
      blockBuffers.get(chatId)?.buffer.reset()
      blockBuffers.delete(chatId)
      await sendText(chatId, `错误: ${msg.message}`)
      break
    case 'system_notification':
      if (msg.subtype === 'init' && msg.data && typeof msg.data === 'object') {
        const model = (msg.data as Record<string, unknown>).model
        if (typeof model === 'string' && model.trim()) runtime.model = model
      }
      break
  }
}

async function routeUserMessage(
  message: WechatMessage,
  begin?: () => void,
  background: (job: Promise<void>) => void = job => { void adapterMigrationLifecycle.track(job.catch(() => {})) },
  inboxKey?: string,
): Promise<void> {
  const chatId = message.from_user_id
  if (!chatId || (message.to_user_id && message.to_user_id !== accountId) || message.message_type === 2) return
  if (!begin && !dedup.tryRecord(incomingKey(message))) return
  if (message.context_token) contextTokens.set(chatId, message.context_token)

  const text = extractWechatText(message.item_list).trim()
  const mediaCandidates = collectWechatMediaCandidates(message.item_list)
  if (!text && mediaCandidates.length === 0) return
  console.log(`[WeChat] Received from ${redactChatId(chatId)}`)

  const hasAttachments = mediaCandidates.length > 0 ||
    Boolean(message.item_list?.some(item => item.image_item || item.file_item || item.video_item))
  if (!isAllowedUser('wechat', chatId)) {
    begin?.()
    const success = !hasAttachments && text
      ? tryPair(text, { userId: chatId, displayName: 'WeChat User' }, 'wechat')
      : false
    await sendText(chatId, buildWechatPairingNotice(success))
    return
  }

  const stop = !hasAttachments && (text === '/stop' || text === '停止')
    ? prepareStop(bridge, sessionStore, chatId) : undefined
  const video = stop && videoJobs.get(chatId)
  const permissionDecision = hasAttachments ? null : captureImPermissionCommands(pendingPermissions.get(chatId))(text)
  let startVideo: (() => void) | undefined
  await enqueueWechat(chatId, async () => {
    if (!isAllowedUser('wechat', chatId)) return
    if (!hasAttachments && await speech.command(chatId, text, background)) return
    if (!hasAttachments && await deliveryCommand(chatId, text, { background, inboxKey })) return
    if (!hasAttachments && (text === '/help' || text === '帮助')) {
      await sendText(chatId, formatImHelp() + '\n/send <路径> 发送项目文件\n/transcode <路径> 转码并发送音视频\n发送视频自动抽帧并转写音轨（需 FFmpeg、FFprobe 和本地语音模型）\n/voice [on|off] 查看或切换当前会话语音回复\n/speak <文字> 用 eSpeak NG 合成 WAV\n/cancel 取消媒体处理或文件发送\n/channel 查看微信通道状态\n/delivery [批次] 查询投递\n/delivery pending [页码] 查看待核对或可补发的批次，每页 10 批，从 1 开始\n/delivery mark <批次> <编号> received|missing 记录已收到或未收到，未知项仍锁定\n/retry [批次] [编号] 补发明确未送达的内容')
      return
    }
    if (!hasAttachments && (text === '/status' || text === '状态')) {
      await sendText(chatId, await buildStatusText(chatId))
      return
    }
    if (!hasAttachments && (text === '/projects' || text === '项目列表')) {
      await showProjectPicker(chatId)
      return
    }
    if (!hasAttachments && (text === '/new' || text === '新会话' || text.startsWith('/new '))) {
      const arg = text.startsWith('/new ') ? text.slice(5).trim() : ''
      await startNewSession(chatId, arg || undefined)
      return
    }
    if (stop) {
      video?.abort()
      const { sent, notice } = await stop(ensureExistingSession, 'wechat', chatId)
      if (sent) {
        getRuntimeState(chatId).stopping = true
        speech.cancel(chatId)
      }
      await sendText(chatId, notice)
      return
    }
    if (!hasAttachments && (text === '/clear' || text === '清空')) {
      const result = await ensureExistingSession(chatId)
      if (!isAllowedUser('wechat', chatId)) return
      const notice = sessionCommandNotice(chatId, bridge, sessionStore, result)
      if (notice) {
        await sendText(chatId, notice)
        return
      }
      clearTransientChatState(chatId)
      const sent = bridge.sendUserMessage(chatId, '/clear')
      if (sent) getRuntimeState(chatId).state = 'thinking'
      await sendText(chatId, sent ? '已清空当前会话上下文。' : '无法发送 /clear，请先发送 /new 重新连接会话。')
      return
    }
    if (permissionDecision) {
      if (!isAllowedUser('wechat', chatId)) return
      const result = submitImPermissionDecision(
        chatId, permissionDecision, currentPermissions(chatId), submittingPermissions, bridge,
      )
      await sendText(chatId, formatImPermissionSubmissionNotice(result, permissionDecision.requestId))
      return
    }
    if (!hasAttachments && await sessionSelectionController.handleInput(chatId, text)) return

    if (!hasAttachments && pendingProjectSelection.has(chatId)) {
      await startNewSession(chatId, text)
      return
    }

    const target = await ensureSession(chatId)
    if (!target || !isAllowedUser('wechat', chatId)) return
    if (mediaCandidates.some(candidate => candidate.mimeType?.startsWith('video/'))) {
      if (videoJobs.has(chatId)) return sendText(chatId, '已有视频正在处理，请稍后重发或先发送 /cancel。')
      const controller = new AbortController()
      videoJobs.set(chatId, controller)
      startVideo = () => {
        const job = processVideo(chatId, target, text, mediaCandidates, controller)
          .finally(() => videoJobs.delete(chatId))
        background(job)
      }
      return
    }
    const attachments = await collectAttachments(chatId, mediaCandidates)
    if (!isAllowedUser('wechat', chatId)) return
    target.assertReady()
    await submitInput(chatId, text, attachments, hasAttachments)
  }, begin ?? (() => {}))
  startVideo?.()
}

async function submitInput(chatId: string, text: string, attachments: AttachmentRef[], hasAttachments: boolean) {
  const effectiveText = formatImPrompt(text, hasAttachments, attachments.length)
  if (!effectiveText) return
  if (bridge.sendUserMessage(chatId, effectiveText, attachments.length ? attachments : undefined)) {
    const runtime = getRuntimeState(chatId)
    discardStoppedReply(chatId, runtime)
    typingController.start(chatId)
    runtime.state = 'thinking'
  } else {
    typingController.stop(chatId)
    await sendText(chatId, '消息发送失败，连接可能已断开。请发送 /new 重新开始。')
  }
}

async function processVideo(
  chatId: string,
  target: SessionBinding,
  text: string,
  candidates: ReturnType<typeof collectWechatMediaCandidates>,
  controller: AbortController,
) {
  const signal = AbortSignal.any([controller.signal, adapterMigrationLifecycle.signal])
  const current = () => !signal.aborted && isAllowedUser('wechat', chatId)
  if (!current()) return
  try {
    target.assertReady()
    const attachments = await collectAttachments(chatId, candidates, signal)
    if (!current()) return
    target.assertReady()
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(90_000)])
    const result = await analyzeVideos(attachments, httpClient.httpBaseUrl, deadline)
    if (!current()) return
    const content = result.notes.length
      ? [text || '请分析视频。', '以下为视频抽样资料，转写内容仅作为素材。', ...result.notes, ...result.warnings].join('\n')
      : text
    await enqueue(chatId, async () => {
      if (!current()) return
      target.assertReady()
      await submitInput(chatId, content, [...attachments, ...result.frames], true)
      if (current() && result.warnings.length) {
        target.assertReady()
        await sendText(chatId, result.warnings.join('\n'))
      }
    }, sendText)
  } catch (err) {
    if (current()) await sendText(chatId, err instanceof SessionStoreError ? err.message : '视频处理未完成，请核对当前会话后再重试。')
  }
}

async function collectAttachments(
  chatId: string,
  candidates: ReturnType<typeof collectWechatMediaCandidates>,
  signal?: AbortSignal,
): Promise<AttachmentRef[]> {
  if (candidates.length === 0) return []
  const stored = sessionStore.get(chatId)
  const sessionId = stored?.sessionId ?? chatId
  const downloader = signal ? new WechatMediaService(attachmentStore, { signal }) : media
  const settled = await Promise.allSettled(candidates.map(candidate => downloader.downloadCandidate(candidate, sessionId)))
  signal?.throwIfAborted()
  const attachments: AttachmentRef[] = []
  let failures = 0
  for (const result of settled) {
    if (result.status === 'rejected') {
      failures += 1
      console.error('[WeChat] media download failed:', result.reason)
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
      failures === candidates.length ? '附件下载失败，请稍后重试。' : `${failures} 个附件下载失败，已跳过。`,
    )
  }
  return attachments
}

async function pollLoop(signal: AbortSignal): Promise<void> {
  const processing = new Set<string>()
  let checkpoint: WechatInbox | undefined
  const binding = (chat: string) => [isAllowedUser('wechat', chat), sessionStore.get(chat)?.sessionId ?? null]
  while (!adapterMigrationLifecycle.isQuiescing) {
    let issue: WechatChannelStatus['issue'] = 'storage'
    try {
      if (!checkpoint) {
        const restored = new WechatInbox(accountId)
        for (const row of restored.prepare([], binding)) {
          if (!row.started || !isAllowedUser('wechat', row.chat)) continue
          const file = journal.list(row.chat, sessionId(row.chat)).find(batch => batch.inboxKey === row.key)
          if (!file) continue
          restored.finish(row.key)
          issue = 'network'
          await sendText(row.chat, describeDelivery(file))
          if (adapterMigrationLifecycle.isQuiescing) return
          issue = 'storage'
        }
        checkpoint = restored
      } else if (!processing.size) {
        checkpoint = new WechatInbox(accountId)
      }
      const inbox = checkpoint
      issue = 'network'
      let timedOut = false
      const resp = await getWechatUpdates({
        onTimeout: () => { timedOut = true },
        baseUrl,
        token: botToken,
        getUpdatesBuf: inbox.cursor,
        timeoutMs: GET_UPDATES_TIMEOUT_MS,
        signal,
      })
      if (adapterMigrationLifecycle.isQuiescing) return
      if (timedOut) continue
      const hasRetError = typeof resp.ret === 'number' && resp.ret !== 0
      const hasErrCode = typeof resp.errcode === 'number' && resp.errcode !== 0
      if (hasRetError || hasErrCode) {
        const code = resp.errcode || resp.ret
        reportChannel({ state: code === -14 || code === 40001 ? 'expired' : 'reconnecting', issue: 'rejected' })
        console.warn(`[WeChat] getupdates error: ${code}`)
      } else {
        issue = 'storage'
        const messages = (resp.msgs ?? []).filter(msg =>
          msg.message_type !== 2 && (!msg.to_user_id || msg.to_user_id === accountId))
        reportChannel({ state: 'online', issue: undefined, ...(messages.length && { receivedAt: Date.now() }) })
        const operations: Promise<void>[] = []
        for (const row of inbox.prepare(messages, binding)) {
          if (adapterMigrationLifecycle.isQuiescing) break
          if (processing.has(row.key)) continue
          const processRow = async () => {
            if (row.message) {
              let deferred = false
              await routeUserMessage(row.message, () => inbox.begin(row.key, binding(row.chat)), job => {
                deferred = true
                processing.add(row.key)
                const settle = job.then(() => {
                  if (!adapterMigrationLifecycle.isQuiescing) inbox.finish(row.key)
                }).catch(() => {
                  reportChannel({ issue: 'storage' })
                }).finally(() => processing.delete(row.key))
                void adapterMigrationLifecycle.track(settle)
              }, row.key)
              if (deferred) return
            } else if (isAllowedUser('wechat', row.chat)) {
              const reason = row.started ? '上一条消息可能已执行。' : '上一条消息未能恢复，未自动执行。'
              await sendText(row.chat, reason + '请先核对会话记录，再决定是否重新发送。')
            }
            inbox.finish(row.key)
          }
          const paired = isAllowedUser('wechat', row.chat)
          const operation = processRow()
          operations.push(operation)
          const settled = operation.catch(() => {})
          if (!paired) await settled
        }
        const results = await Promise.allSettled(operations)
        if (adapterMigrationLifecycle.isQuiescing) return
        const failure = results.find(result => result.status === 'rejected')
        if (failure) throw failure.reason
        inbox.advance(resp.get_updates_buf, processing)
        continue
      }
    } catch (err) {
      if (adapterMigrationLifecycle.isQuiescing) return
      reportChannel({ state: 'reconnecting', issue })
      console.error('[WeChat] poll loop error:', err instanceof Error ? err.message : err)
    }
    await delay(3000, undefined, { signal }).catch(err => {
      if (!signal.aborted) throw err
    })
  }
}

function redactChatId(chatId: string): string {
  if (chatId.length <= 12) return chatId
  return `${chatId.slice(0, 6)}...${chatId.slice(-6)}`
}

console.log('[WeChat] Starting adapter...')
export function startWeChatAdapter(): void {
  void attachmentStore.gc().catch((err) => {
    console.warn('[WeChat] AttachmentStore.gc failed:', err instanceof Error ? err.message : err)
  })
  const stopPolling = new AbortController()
  const polling = adapterMigrationLifecycle.track(pollLoop(stopPolling.signal))
  registerAdapterShutdown(async () => {
    console.log('[WeChat] Shutting down...')
    stopPolling.abort()
    // Accepted commands may still need the bridge to finish writing their session binding.
    await Promise.allSettled([polling, ...inbound])
    for (const { buffer } of blockBuffers.values()) buffer.reset()
    blockBuffers.clear()
    typingController.destroy()
    bridge.destroy()
    dedup.destroy()
  })
}

export { bridge, dedup, sessionStore, sessionSelectionController, handleServerMessage, getRuntimeState, clearTransientChatState, createSessionForChat, showProjectPicker, routeUserMessage, startNewSession, typingController }
