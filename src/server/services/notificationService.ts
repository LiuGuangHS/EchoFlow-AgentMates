/**
 * NotificationService — 定时任务完成后通过 IM 渠道推送通知
 *
 * 直接调用 Telegram Bot API / 飞书与 Lark Open API（HTTP），不依赖 adapter sidecar
 * 或第三方 SDK，确保即使 adapter 进程未运行也能推送。
 */

import { createHmac } from 'node:crypto'
import { assertHeld } from '../../utils/lockfile.js'
import { adapterService, type AdapterFileConfig } from './adapterService.js'
import type { TaskRun } from './cronScheduler.js'
import type { TaskNotificationConfig } from './cronService.js'
import { feishuNotificationTarget, telegramNotificationTarget } from './scheduledTaskNotificationCapabilities.js'
import type { ScheduledReminder } from './scheduledTaskReceipts.js'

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
  owner?: AbortSignal,
): Promise<Record<string, unknown> | 'rejected' | 'unknown'> {
  owner?.throwIfAborted()
  let signal: AbortSignal | undefined
  try {
    const timeout = AbortSignal.timeout(10_000)
    signal = owner ? AbortSignal.any([owner, timeout]) : timeout
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (bearer) headers.Authorization = `Bearer ${bearer}`
    const response = await fetch(url, {
      method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal,
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      const rejected = response.status >= 400 && response.status < 500 && response.status !== 408
      console.error(`${label} ${rejected ? 'rejected' : 'unknown'} (HTTP ${response.status})`)
      return rejected ? 'rejected' : 'unknown'
    }
    const data = await response.json()
    if (data && typeof data === 'object') return data as Record<string, unknown>
    console.error(`${label} unknown (invalid response)`)
  } catch {
    const reason = owner?.aborted ? 'cancelled' : signal?.aborted ? 'timeout' : 'request or response error'
    console.error(`${label} unknown (${reason})`)
  }
  return 'unknown'
}

type NotificationSettings = NonNullable<AdapterFileConfig['telegram' | 'feishu']>
type NotificationTarget = NonNullable<ReturnType<typeof telegramNotificationTarget> | ReturnType<typeof feishuNotificationTarget>>
type ReminderDelivery = {
  reminders: ScheduledReminder[]
  save(): Promise<void>
  allowed(channel: ScheduledReminder['channel']): Promise<boolean>
  signal: AbortSignal
}

function matchesRecipient(id: unknown, key: string): boolean {
  return id === key || (typeof id === 'number' && Number.isSafeInteger(id) && id > 0 && String(id) === key)
}

// Persist a run-specific tag for the bot, region and original grant. The receipt
// must never contain a user ID, bot credential or notification body.
function recipientKey(runId: string, target: NotificationTarget, settings: NotificationSettings, userId: string | number) {
  const id = String(userId)
  const allowed = Array.isArray(settings.allowedUsers) && settings.allowedUsers.some(value => matchesRecipient(value, id))
  const paired = Array.isArray(settings.pairedUsers) && settings.pairedUsers.find(user => matchesRecipient(user?.userId, id))
  const grant = allowed ? 'allowed' : ['paired', paired ? paired.pairedAt : null]
  const channel = 'botToken' in target ? 'telegram' : 'feishu'
  const account = 'botToken' in target ? null : [target.api.base, target.appId]
  return createHmac('sha256', 'botToken' in target ? target.botToken : target.appSecret)
    .update(JSON.stringify([runId, channel, account, id, grant])).digest('hex')
}

function recipientsFor(runId: string, target: NotificationTarget, settings: NotificationSettings, delivery?: ReminderDelivery) {
  const channel = 'botToken' in target ? 'telegram' : 'feishu'
  const pending = delivery && new Map(delivery.reminders.map(item => [item.recipient, item]))
  const recipients: { id: string | number; reminder: ScheduledReminder }[] = []
  for (const id of target.recipients) {
    const recipient = recipientKey(runId, target, settings, id)
    const reminder: ScheduledReminder | undefined = pending
      ? pending.get(recipient)
      : { channel, recipient, state: 'pending' }
    if (reminder?.channel !== channel || reminder.state !== 'pending') continue
    pending?.delete(recipient)
    recipients.push({ id, reminder })
  }
  // Include revoked grants in the next checkpoint even if a later send fails.
  for (const item of pending?.values() ?? []) {
    if (item.channel === channel && item.state === 'pending') item.state = 'cancelled'
  }
  return recipients
}

function imChannels(notification: TaskNotificationConfig): ScheduledReminder['channel'][] {
  if (notification.enabled !== true || !Array.isArray(notification.channels)) return []
  return [...new Set(notification.channels.filter(channel => channel === 'telegram' || channel === 'feishu'))]
}

export async function captureTaskReminders(runId: string, notification: TaskNotificationConfig): Promise<ScheduledReminder[]> {
  const channels = imChannels(notification)
  if (!channels.length) return []
  const config = await readConfig().catch(() => undefined)
  if (!config) return []
  const reminders: ScheduledReminder[] = []
  for (const channel of channels) {
    const settings = config[channel]
    const target = channel === 'telegram' ? telegramNotificationTarget(config.telegram) : feishuNotificationTarget(config.feishu)
    if (!settings || !target) continue
    for (const { reminder } of recipientsFor(runId, target, settings)) reminders.push(reminder)
  }
  return reminders
}

// Start from the validated, deduplicated recipients. Only a current allow-list
// entry or the original pairing can authorize a delivery still in flight.
function stillAuthorized(original: NotificationSettings, current: NotificationSettings, userId: string | number): boolean {
  const key = String(userId)
  const matches = (id: unknown) => matchesRecipient(id, key)
  if (Array.isArray(current.allowedUsers) && current.allowedUsers.some(matches)) return true
  if (!Array.isArray(original.pairedUsers) || !Array.isArray(current.pairedUsers)) return false
  const paired = original.pairedUsers.find(user => matches(user?.userId))
  return !!paired && current.pairedUsers.some(user =>
    matches(user?.userId) && user.pairedAt === paired.pairedAt,
  )
}

async function readConfig() {
  try {
    return await adapterService.getRawConfig('notifications')
  } catch {
    console.error('[Notification] Failed to read adapter config')
    throw new Error('Cannot verify scheduled reminder recipients')
  }
}

async function authorized(
  reminder: ScheduledReminder, delivery: ReminderDelivery | undefined, verifyRecipient: () => Promise<boolean>,
) {
  delivery?.signal.throwIfAborted()
  const allowed = !delivery || await delivery.allowed(reminder.channel)
  const valid = allowed && await verifyRecipient()
  delivery?.signal.throwIfAborted()
  if (delivery) assertHeld()
  return valid
}

async function deliverRecipient(
  reminder: ScheduledReminder,
  delivery: ReminderDelivery | undefined,
  verifyRecipient: () => Promise<boolean>,
  submit: () => Promise<'accepted' | 'rejected' | 'unknown'>,
) {
  const permitted = await authorized(reminder, delivery, verifyRecipient)
  if (reminder.state !== 'pending') return
  if (!permitted) {
    reminder.state = 'cancelled'
    return
  }
  if (delivery) {
    // A lost acknowledgement must leave durable evidence of a possible send.
    reminder.state = 'unknown'
    try {
      await delivery.save()
    } catch (error) {
      // No request was started. The caller can retry the failed checkpoint.
      reminder.state = 'pending'
      throw error
    }
    // Saving can yield to a task edit, a revocation or a scheduler shutdown.
    if (!await authorized(reminder, delivery, verifyRecipient)) {
      reminder.state = 'cancelled'
      return
    }
  }
  reminder.state = await submit()
  if (delivery && reminder.state !== 'unknown') await delivery.save()
}

// ─── Telegram ─────────────────────────────────────────────────────────────────

const TELEGRAM_API = 'https://api.telegram.org'
const TELEGRAM_TEXT_LIMIT = 4000

async function sendTelegram(config: AdapterFileConfig['telegram'], run: TaskRun, delivery?: ReminderDelivery): Promise<void> {
  const target = telegramNotificationTarget(config)
  if (!config || !target) {
    console.warn('[Notification] Telegram unavailable, skipping')
    return
  }
  const recipients = recipientsFor(run.id, target, config, delivery)
  // Telegram message limit ~4096 chars; trim with margin
  const text = buildMarkdown(run)
  const trimmed = text.length > TELEGRAM_TEXT_LIMIT
    ? text.slice(0, TELEGRAM_TEXT_LIMIT) + '…'
    : text

  const url = `${TELEGRAM_API}/bot${target.botToken}/sendMessage`
  for (const [index, { id, reminder }] of recipients.entries()) {
    const label = `[Notification] Telegram recipient #${index + 1}`
    await deliverRecipient(reminder, delivery, async () => {
      const current = (await readConfig())?.telegram
      return !!current && current.botToken === config.botToken && stillAuthorized(config, current, id) &&
        (!delivery || recipientKey(run.id, target, current, id) === reminder.recipient)
    }, async () => {
      const data = await postJson(label, url, { chat_id: id, text: trimmed, parse_mode: 'Markdown' }, undefined, delivery?.signal)
      if (typeof data === 'string') return data
      if (data.ok === true) {
        console.debug(`${label} accepted`)
        return 'accepted'
      }
      const state = data.ok === false ? 'rejected' : 'unknown'
      console.error(`${label} ${state}`)
      return state
    })
  }
}

// ─── Feishu / Lark ────────────────────────────────────────────────────────────

async function postFeishu(label: string, url: string, body: Record<string, unknown>, token?: string, signal?: AbortSignal): ReturnType<typeof postJson> {
  const data = await postJson(label, url, body, token, signal)
  if (typeof data === 'string' || data.code === 0) return data
  if (Number.isSafeInteger(data.code)) {
    console.error(`${label} rejected (code ${data.code})`)
    return 'rejected'
  }
  console.error(`${label} unknown (invalid response)`)
  return 'unknown'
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

async function sendFeishu(
  config: AdapterFileConfig['feishu'], run: TaskRun, delivery?: ReminderDelivery,
): Promise<'rejected' | 'unknown' | undefined> {
  const target = feishuNotificationTarget(config)
  if (!config || !target) {
    console.warn('[Notification] Feishu/Lark unavailable, skipping')
    return
  }
  const recipients = recipientsFor(run.id, target, config, delivery)
  if (!recipients.length) return
  const { api, appId, appSecret } = target
  const tokenLabel = `[Notification] ${api.name} token`
  let token: string | undefined
  const content = buildFeishuCard(run)
  const url = `${api.base}/im/v1/messages?receive_id_type=open_id`
  for (const [index, { id, reminder }] of recipients.entries()) {
    const label = `[Notification] ${api.name} recipient #${index + 1}`
    const verifyRecipient = async () => {
      const current = (await readConfig())?.feishu
      return !!current && current.appId === config.appId && current.appSecret === config.appSecret &&
        current.domain === config.domain && stillAuthorized(config, current, id) &&
        (!delivery || recipientKey(run.id, target, current, id) === reminder.recipient)
    }
    if (!token) {
      if (!await authorized(reminder, delivery, verifyRecipient)) {
        reminder.state = 'cancelled'
        continue
      }
      // Authentication cannot deliver a message. Leave every unsent card pending
      // on interruption or a lost response, including the first recipient.
      const data = await postFeishu(tokenLabel, `${api.base}/auth/v3/tenant_access_token/internal`, {
        app_id: appId, app_secret: appSecret,
      }, undefined, delivery?.signal)
      delivery?.signal.throwIfAborted()
      if (typeof data === 'string') return data
      const auth = data.tenant_access_token
      if (typeof auth !== 'string' || !/^[\x21-\x7e]+$/.test(auth)) {
        console.error(`${tokenLabel} unknown (invalid token)`)
        return 'unknown'
      }
      token = auth
    }
    await deliverRecipient(reminder, delivery, verifyRecipient, async () => {
      const result = await postFeishu(label, url, { receive_id: id, msg_type: 'interactive', content }, token, delivery?.signal)
      if (typeof result === 'string') return result
      console.debug(`${label} accepted`)
      return 'accepted'
    })
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

export async function sendTaskNotification(
  run: TaskRun,
  notification: TaskNotificationConfig,
  delivery?: ReminderDelivery,
): Promise<void> {
  const pending = delivery?.reminders.filter(item => item.state === 'pending')
  if (pending && !pending.length) return
  delivery?.signal.throwIfAborted()
  const channels = imChannels(notification)
  let tokenUnavailable = false
  let config: AdapterFileConfig
  try {
    config = channels.length ? await readConfig() : {}
  } catch (error) {
    if (delivery) throw error
    return
  }
  for (const channel of channels) {
    try {
      delivery?.signal.throwIfAborted()
      if (channel === 'telegram') {
        await sendTelegram(config?.telegram, run, delivery)
      } else {
        tokenUnavailable = await sendFeishu(config?.feishu, run, delivery) === 'unknown'
      }
    } catch (error) {
      if (delivery) throw error
      console.error(`[Notification] ${channel} notification error`)
    }
  }
  if (!delivery || !pending) return
  delivery.signal.throwIfAborted()
  // An unavailable channel or a changed bot cannot inherit a pending send later.
  for (const item of pending) {
    if (tokenUnavailable && item.channel === 'feishu') continue
    if (item.state === 'pending') item.state = 'cancelled'
  }
  if (pending.some(item => item.state === 'cancelled')) await delivery.save()
  if (tokenUnavailable) throw new Error('Scheduled reminder token unavailable')
}
