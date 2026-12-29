/**
 * NotificationService — 定时任务完成后通过 IM 渠道推送通知
 *
 * 直接调用 Telegram Bot API / 飞书与 Lark Open API（HTTP），不依赖 adapter sidecar
 * 或第三方 SDK，确保即使 adapter 进程未运行也能推送。
 */

import { adapterService, type AdapterFileConfig } from './adapterService.js'
import type { TaskRun } from './cronScheduler.js'
import type { TaskNotificationConfig } from './cronService.js'
import { feishuNotificationTarget, telegramNotificationTarget } from './scheduledTaskNotificationCapabilities.js'

// ─── Message formatting ──────────────────────────────────────────────────────

function formatDuration(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
}

function statusEmoji(status: TaskRun['status']): string {
  switch (status) {
    case 'completed': return '✅'
    case 'failed': return '❌'
    case 'timeout': return '⏰'
    default: return 'ℹ️'
  }
}

function statusText(status: TaskRun['status']): string {
  switch (status) {
    case 'completed': return 'Completed'
    case 'failed': return 'Failed'
    case 'timeout': return 'Timeout'
    default: return status
  }
}

function buildMarkdown(run: TaskRun): string {
  const emoji = statusEmoji(run.status)
  const lines: string[] = []

  lines.push(`${emoji} **${run.taskName}**`)
  lines.push('')
  lines.push(`**Status**: ${statusText(run.status)}`)
  if (run.durationMs != null) {
    lines.push(`**Duration**: ${formatDuration(run.durationMs)}`)
  }

  if (run.status === 'failed' && run.error) {
    lines.push('')
    lines.push('**Error**:')
    const errorText = run.error.length > 500 ? run.error.slice(0, 500) + '…' : run.error
    lines.push(errorText)
  }

  if (run.output) {
    lines.push('')
    lines.push('**Result**:')
    const outputText = run.output.length > 2000 ? run.output.slice(0, 2000) + '…' : run.output
    lines.push(outputText)
  }

  return lines.join('\n')
}

// A lost acknowledgement may follow a successful delivery. Log only the
// platform, recipient ordinal and outcome, and never replay the request.
async function postJson(
  label: string,
  url: string,
  body: Record<string, unknown>,
  bearer?: string,
): Promise<Record<string, unknown> | undefined> {
  let signal: AbortSignal | undefined
  try {
    signal = AbortSignal.timeout(10_000)
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (bearer) headers.Authorization = `Bearer ${bearer}`
    const response = await fetch(url, {
      method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal,
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      const rejected = response.status >= 400 && response.status < 500 && response.status !== 408
      console.error(`${label} ${rejected ? 'rejected' : 'unknown'} (HTTP ${response.status})`)
      return
    }
    const data = await response.json()
    if (data && typeof data === 'object') return data as Record<string, unknown>
    console.error(`${label} unknown (invalid response)`)
  } catch {
    console.error(`${label} unknown (${signal?.aborted ? 'timeout' : 'request or response error'})`)
  }
}

type NotificationSettings = NonNullable<AdapterFileConfig['telegram' | 'feishu']>

// Start from the validated, deduplicated recipients. Only a current allow-list
// entry or the original pairing can authorize a delivery still in flight.
function stillAuthorized(original: NotificationSettings, current: NotificationSettings, userId: string | number): boolean {
  const key = String(userId)
  const matches = (id: unknown) => id === key ||
    (typeof id === 'number' && Number.isSafeInteger(id) && id > 0 && String(id) === key)
  if (Array.isArray(current.allowedUsers) && current.allowedUsers.some(matches)) return true
  if (!Array.isArray(original.pairedUsers) || !Array.isArray(current.pairedUsers)) return false
  const paired = original.pairedUsers.find(user => matches(user?.userId))
  return !!paired && current.pairedUsers.some(user =>
    matches(user?.userId) && user.pairedAt === paired.pairedAt,
  )
}

// ─── Telegram ─────────────────────────────────────────────────────────────────

const TELEGRAM_API = 'https://api.telegram.org'
const TELEGRAM_TEXT_LIMIT = 4000

async function sendTelegram(config: AdapterFileConfig['telegram'], run: TaskRun): Promise<void> {
  const target = telegramNotificationTarget(config)
  if (!config || !target) {
    console.warn('[Notification] Telegram unavailable, skipping')
    return
  }
  const { botToken, recipients } = target
  // Telegram message limit ~4096 chars; trim with margin
  const text = buildMarkdown(run)
  const trimmed = text.length > TELEGRAM_TEXT_LIMIT
    ? text.slice(0, TELEGRAM_TEXT_LIMIT) + '…'
    : text

  const url = `${TELEGRAM_API}/bot${botToken}/sendMessage`
  for (const [index, chatId] of recipients.entries()) {
    const current = (await adapterService.getRawConfig())?.telegram
    if (!current || current.botToken !== config.botToken) break
    if (!stillAuthorized(config, current, chatId)) continue
    const label = `[Notification] Telegram recipient #${index + 1}`
    const data = await postJson(label, url, { chat_id: chatId, text: trimmed, parse_mode: 'Markdown' })
    if (!data) continue
    if (data.ok === true) console.debug(`${label} accepted`)
    else console.error(`${label} ${data.ok === false ? 'rejected' : 'unknown'}`)
  }
}

// ─── Feishu / Lark ────────────────────────────────────────────────────────────

async function postFeishu(label: string, url: string, body: Record<string, unknown>, token?: string) {
  const data = await postJson(label, url, body, token)
  if (!data || data.code === 0) return data
  if (Number.isSafeInteger(data.code)) console.error(`${label} rejected (code ${data.code})`)
  else console.error(`${label} unknown (invalid response)`)
}

function buildFeishuCard(run: TaskRun): string {
  const emoji = statusEmoji(run.status)
  const headerTemplate = run.status === 'completed' ? 'green' : 'red'
  const headerTitle = `${emoji} ${run.taskName}`

  // Meta line
  const metaLine = [
    `**Status**: ${statusText(run.status)}`,
    run.durationMs != null ? `**Duration**: ${formatDuration(run.durationMs)}` : '',
  ].filter(Boolean).join('　　')

  // Result / error content
  const bodyParts: string[] = []
  if (run.status === 'failed' && run.error) {
    const errorText = run.error.length > 500 ? run.error.slice(0, 500) + '…' : run.error
    bodyParts.push(`**Error**:\n${errorText}`)
  }
  if (run.output) {
    const outputText = run.output.length > 3000 ? run.output.slice(0, 3000) + '…' : run.output
    bodyParts.push(outputText)
  }

  // Schema 2.0 interactive card — renders markdown correctly
  const elements: Record<string, unknown>[] = [
    { tag: 'markdown', content: metaLine, text_align: 'left' },
  ]
  if (bodyParts.length > 0) {
    elements.push({ tag: 'hr' })
    elements.push({ tag: 'markdown', content: bodyParts.join('\n\n'), text_align: 'left' })
  }

  const card = {
    schema: '2.0',
    header: {
      template: headerTemplate,
      title: { tag: 'plain_text', content: headerTitle },
    },
    body: { elements },
  }

  return JSON.stringify(card)
}

async function currentFeishuBot(original: NonNullable<AdapterFileConfig['feishu']>) {
  const current = (await adapterService.getRawConfig())?.feishu
  if (current && current.appId === original.appId && current.appSecret === original.appSecret &&
      current.domain === original.domain) return current
}

async function sendFeishu(config: AdapterFileConfig['feishu'], run: TaskRun): Promise<void> {
  const target = feishuNotificationTarget(config)
  if (!config || !target) {
    console.warn('[Notification] Feishu/Lark unavailable, skipping')
    return
  }
  // Another channel may have been delivering while this bot was replaced.
  if (!await currentFeishuBot(config)) return
  const { api, appId, appSecret, recipients } = target
  const tokenLabel = `[Notification] ${api.name} token`
  const data = await postFeishu(tokenLabel, `${api.base}/auth/v3/tenant_access_token/internal`, {
    app_id: appId, app_secret: appSecret,
  })
  if (!data) return
  const token = data.tenant_access_token
  // Validate once before putting a tenant token into every recipient's Authorization header.
  if (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token)) {
    console.error(`${tokenLabel} unknown (invalid token)`)
    return
  }
  const content = buildFeishuCard(run)
  const url = `${api.base}/im/v1/messages?receive_id_type=open_id`
  for (const [index, userId] of recipients.entries()) {
    const current = await currentFeishuBot(config)
    if (!current) break
    if (!stillAuthorized(config, current, userId)) continue
    const label = `[Notification] ${api.name} recipient #${index + 1}`
    const receipt = await postFeishu(label, url, { receive_id: userId, msg_type: 'interactive', content }, token)
    if (receipt) console.debug(`${label} accepted`)
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

export async function sendTaskNotification(
  run: TaskRun,
  notification: TaskNotificationConfig,
): Promise<void> {
  if (!notification.enabled) return
  const imChannels = notification.channels.filter(channel => channel === 'telegram' || channel === 'feishu')
  if (!imChannels.length) return

  let config: AdapterFileConfig
  try {
    config = await adapterService.getRawConfig()
  } catch {
    console.error('[Notification] Failed to read adapter config')
    return
  }

  for (const channel of new Set(imChannels)) {
    try {
      if (channel === 'telegram') {
        await sendTelegram(config?.telegram, run)
      } else {
        await sendFeishu(config?.feishu, run)
      }
    } catch {
      console.error(`[Notification] ${channel} notification error`)
    }
  }
}
