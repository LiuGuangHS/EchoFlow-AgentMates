import { reportChannelState } from '../common/channel-state.js'
import { adapterMigrationLifecycle, registerAdapterShutdown } from '../common/migration-lifecycle.js'
/**
 * QQ Adapter for EchoFlow AgentMates Desktop
 *
 * Uses the official QQ Open Platform SDK (`@tencent-connect/qqbot-nodejs`) over
 * the WebSocket gateway, so no public callback URL is needed. Credentials
 * (`appId` / `appSecret`) come from the QR binding in Desktop Settings → IM,
 * or from QQ_APP_ID / QQ_APP_SECRET.
 *
 * 启动：QQ_APP_ID=xxx QQ_APP_SECRET=yyy bun run qq/index.ts
 */

import { MediaFileType, QQBot, type ReplyTarget, type StreamSession } from '@tencent-connect/qqbot-nodejs'
import { ApiError } from '@tencent-connect/qqbot-nodejs/protocol'
import { WsBridge, type AttachmentRef } from '../common/ws-bridge.js'
import { MessageDedup } from '../common/message-dedup.js'
import { loadConfig } from '../common/config.js'
import { splitMessage } from '../common/format.js'
import { SessionStore } from '../common/session-store.js'
import { createAdapterClient } from '../common/adapter-client.js'
import { AttachmentStore } from '../common/attachment/attachment-store.js'
import { checkAttachmentLimit } from '../common/attachment/attachment-limits.js'
import {
  currentReplyAnchor,
  ImChatRuntime,
  type ChatPort,
  type OutboundImage,
  type ResponseStream,
} from '../common/chat-runtime.js'
import { extractQqPayload, type QqInboundAttachment } from './extract-payload.js'
import { QqMediaService } from './media.js'

const QQ_TEXT_LIMIT = 1_500
/** QQ throttles stream frames; the SDK enforces a 300 ms floor of its own. */
const QQ_STREAM_THROTTLE_MS = 600
const TYPING_SECONDS = 30

const config = loadConfig()
if (!config.qq.appId || !config.qq.appSecret) {
  console.error('[QQ] Missing QQ_APP_ID / QQ_APP_SECRET. Bind QQ in Desktop Settings > IM.')
  process.exit(1)
}

const bot = new QQBot({
  appId: config.qq.appId,
  appSecret: config.qq.appSecret,
  accountId: config.qq.appId,
  transport: 'websocket',
  tokenPrefetch: 'sync',
  logger: {
    debug: () => {},
    info: () => {},
    warn: (...args: unknown[]) => console.warn('[QQ][sdk]', ...args),
    error: (...args: unknown[]) => console.error('[QQ][sdk]', ...args),
  },
})

const bridge = new WsBridge(config.serverUrl, 'qq')
const dedup = new MessageDedup()
const sessionStore = new SessionStore(undefined, { platform: 'qq', accountId: config.qq.appId })
const { httpClient, defaultWorkDir } = createAdapterClient(config, config.qq)
const attachmentStore = new AttachmentStore()
const media = new QqMediaService(attachmentStore)
attachmentStore.gc().catch((err) => {
  console.warn('[QQ] AttachmentStore.gc failed:', err instanceof Error ? err.message : err)
})

function targetFor(chatId: string): ReplyTarget {
  return { scope: 'c2c', targetId: chatId, msgId: currentReplyAnchor() }
}

async function sendPlainText(target: ReplyTarget, text: string): Promise<void> {
  for (const chunk of splitMessage(text, QQ_TEXT_LIMIT)) {
    await bot.sendText(target, chunk)
  }
}

/**
 * One assistant turn rendered as a QQ C2C stream message.
 *
 * `stream_messages` is C2C-only and anchored to the inbound message id, so a
 * turn with no known reply anchor degrades to ordinary messages instead of
 * failing. `update()` takes the *full* text, so this class accumulates.
 */
class QqResponse implements ResponseStream {
  private session: StreamSession | null = null
  private accumulated = ''
  /** Acknowledged or uncertain text cannot be sent again in a new bubble. */
  private submitted = 0
  private nextFrameAt = 0
  private failure?: 'rejected' | 'unknown'
  private pendingFrame?: Promise<void>

  constructor(private readonly target: ReplyTarget) {
    if (target.scope !== 'c2c' || !target.msgId) return
    try {
      this.session = bot.openStream({ target, throttleMs: QQ_STREAM_THROTTLE_MS })
    } catch (err) {
      console.warn('[QQ] openStream failed:', err instanceof Error ? err.message : err)
    }
  }

  async append(delta: string): Promise<void> {
    if (!delta) return
    this.accumulated += delta
    if (!this.session || this.failure || this.pendingFrame || Date.now() < this.nextFrameAt) return
    this.pendingFrame = this.sendFrame(this.session)
    try {
      await this.pendingFrame
    } finally {
      this.pendingFrame = undefined
    }
  }

  private async sendFrame(session: StreamSession): Promise<void> {
    // Within the SDK throttle window update() resolves before sending. Keep
    // that tail here until the SDK can actually submit a frame.
    const text = this.accumulated
    try {
      await session.update(text)
      this.nextFrameAt = Date.now() + QQ_STREAM_THROTTLE_MS
      this.submitted = text.length
    } catch (err) {
      // A lost response, including an unreadable 2xx, can follow a committed
      // frame. Only an explicit rejection permits fallback for this text.
      const rejected = err instanceof ApiError &&
        [400, 401, 403, 404, 405, 413, 415, 422, 429].includes(err.httpStatus)
      this.failure = rejected ? 'rejected' : 'unknown'
      if (!rejected) this.submitted = text.length
      console.warn('[QQ] stream update failed:', err instanceof Error ? err.message : err)
    }
  }

  async finish(): Promise<void> {
    const session = this.session
    this.session = null
    // Session teardown can overtake the buffer's in-flight append. Calling
    // complete() before it settles can resend a failed update as a DONE frame.
    await this.pendingFrame

    if (session && !this.failure && this.submitted < this.accumulated.length) {
      const wait = this.nextFrameAt - Date.now()
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
      await this.sendFrame(session)
    }
    if (session && !this.failure) {
      try {
        await session.complete()
        this.accumulated = ''
        return
      } catch (err) {
        console.warn('[QQ] stream complete failed:', err instanceof Error ? err.message : err)
      }
    }
    session?.cancel()
    const remainder = this.accumulated.slice(this.submitted).trim()
    this.accumulated = ''
    const text = this.failure === 'unknown'
      ? ['部分回复的投递结果未确认，请在 EchoFlow AgentMates 中查看完整回复。', remainder].filter(Boolean).join('\n\n')
      : remainder
    if (text) await sendPlainText(this.target, text)
  }
}

const port: ChatPort = {
  platform: 'qq',
  logPrefix: '[QQ]',
  async sendNotice(chatId, text) {
    await sendPlainText(targetFor(chatId), text)
  },
  createResponse(chatId) {
    return new QqResponse(targetFor(chatId))
  },
  async sendImage(chatId, image: OutboundImage) {
    const check = checkAttachmentLimit('image', image.buffer.length, image.mime)
    if (check.ok === false) {
      console.warn('[QQ] Outbound image rejected:', check.hint)
      return
    }
    await bot.sendMedia({
      target: targetFor(chatId),
      fileType: MediaFileType.IMAGE,
      buffer: image.buffer,
      content: image.alt,
    })
  },
  setBusy(chatId, busy) {
    if (!busy) return
    const target = targetFor(chatId)
    if (target.scope !== 'c2c') return
    // Typing is a courtesy signal; a failure must never surface to the user.
    void bot.sendTyping(target, TYPING_SECONDS).catch(() => {})
  },
}

const runtime = new ImChatRuntime({
  port,
  config,
  platformConfig: config.qq,
  bridge,
  sessionStore,
  httpClient,
  defaultWorkDir,
  dedup,
  flushIntervalMs: 600,
  flushCharThreshold: 200,
})

async function collectAttachments(
  chatId: string,
  attachments: QqInboundAttachment[],
  seed: string,
): Promise<AttachmentRef[]> {
  if (attachments.length === 0) return []
  const sessionId = sessionStore.get(chatId)?.sessionId ?? chatId
  const settled = await Promise.allSettled(
    attachments.map((attachment, index) =>
      media.downloadAttachment(attachment, sessionId, `${seed}-${index}`),
    ),
  )

  const refs: AttachmentRef[] = []
  let failures = 0
  for (const result of settled) {
    if (result.status === 'rejected') {
      failures += 1
      console.error('[QQ] attachment download failed:', result.reason)
      continue
    }
    const local = result.value
    const check = checkAttachmentLimit(local.kind, local.size, local.mimeType)
    if (check.ok === false) {
      await port.sendNotice(chatId, check.hint)
      continue
    }
    refs.push(
      local.kind === 'image'
        ? { type: 'image', name: local.name, data: local.buffer.toString('base64'), mimeType: local.mimeType }
        : { type: 'file', name: local.name, path: local.path, mimeType: local.mimeType },
    )
  }
  if (failures > 0) {
    await port.sendNotice(
      chatId,
      failures === attachments.length ? '附件下载失败，请稍后重试。' : `${failures} 个附件下载失败，已跳过。`,
    )
  }
  return refs
}

bot.on('message', async (_ctx, message) => {
  const payload = extractQqPayload(message as never)
  if (!payload) return

  await runtime.handleInbound({
    chatId: payload.chatId,
    replyAnchor: message.messageId ?? null,
    userId: payload.userId,
    displayName: payload.displayName,
    dedupKey: payload.dedupKey,
    text: payload.text,
    hasAttachments: payload.attachments.length > 0 ||
      Boolean(payload.text && message.attachments?.some(item => item && !item.asr_refer_text)),
    loadAttachments: () => collectAttachments(
      payload.chatId,
      payload.attachments,
      payload.dedupKey,
    ),
  })
})

bot.on('ready', () => reportChannelState('online'))
bot.on('ready', () => console.log('[QQ] Gateway ready, bot is running!'))
bot.on('resumed', () => console.log('[QQ] Gateway session resumed'))
bot.on('error', (err: Error) => console.error('[QQ] Connection error:', err.message))

console.log('[QQ] Starting adapter...')
console.log(`[QQ] Server: ${config.serverUrl}`)
console.log(`[QQ] App: ${config.qq.appId}`)
// This promise owns the remote gateway lifetime. Shutdown stops the gateway
// separately and waits for admitted work, which the chat runtime tracks.
void bot.start().catch((err) => {
  if (adapterMigrationLifecycle.isQuiescing) {
    // A pending prefetch can start the SDK token refresher after stop() cleared its gateway controller.
    bot.stop()
    return
  }
  console.error('[QQ] Failed to start:', err instanceof Error ? err.message : err)
  process.exit(1)
})

registerAdapterShutdown(async () => {
  console.log('[QQ] Shutting down...')
  try {
    await bot.stop()
  } catch {
    // Best-effort: the process is exiting either way.
  }
  bridge.destroy()
  dedup.destroy()
})
