import { adapterService, type AdapterFileConfig } from './adapterService.js'
import type { TaskNotificationConfig } from '../../shared/taskSchedule.js'

export type ScheduledTaskNotificationCapabilities = {
  channels: Record<TaskNotificationConfig['channels'][number], boolean>
}

function credential(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : ''
  return text.startsWith('****') ? '' : text
}

// Pairing compares IDs as strings. Keep the first current pairing's wire type,
// while accepting legacy records that contain only an ID.
function recipientIds(config: AdapterFileConfig['telegram'] | AdapterFileConfig['feishu']) {
  const ids = new Map<string, { id: string | number; legacy: boolean }>()
  function add(id: unknown, legacy = false) {
    if (typeof id === 'number') {
      if (!Number.isSafeInteger(id) || id <= 0) return
    } else if (typeof id !== 'string' || !id || /[\s\0]/.test(id)) return
    const key = String(id)
    if (!ids.has(key)) ids.set(key, { id, legacy })
  }
  if (Array.isArray(config?.pairedUsers)) {
    for (const user of config.pairedUsers) {
      const legacy = user?.displayName === undefined && user?.pairedAt === undefined
      add(user?.userId, legacy)
    }
  }
  if (Array.isArray(config?.allowedUsers)) {
    for (const id of config.allowedUsers) add(id)
  }
  return ids
}

export function telegramNotificationTarget(config: AdapterFileConfig['telegram']) {
  const botToken = credential(config?.botToken)
  if (!botToken) return
  const recipients = [...recipientIds(config).values()]
    .filter(({ id }) => /^[1-9]\d*$/.test(String(id)) && Number.isSafeInteger(Number(id)))
    .map(({ id, legacy }) => legacy ? Number(id) : id)
  if (recipients.length) return { botToken, recipients }
}

export function feishuNotificationTarget(config: AdapterFileConfig['feishu']) {
  const domain = config?.domain
  // Only a missing domain predates tenant selection. Never fall back across regions.
  if (domain !== undefined && domain !== 'feishu' && domain !== 'lark') return
  const appId = credential(config?.appId)
  const appSecret = credential(config?.appSecret)
  if (!appId || !appSecret) return
  const recipients = [...recipientIds(config).keys()]
  if (!recipients.length) return
  const api = domain === 'lark'
    ? { name: 'Lark', base: 'https://open.larksuite.com/open-apis' }
    : { name: 'Feishu', base: 'https://open.feishu.cn/open-apis' }
  return { appId, appSecret, recipients, api }
}

/** Expose readiness only; credentials, recipients and pairing details stay on the host. */
export async function getScheduledTaskNotificationCapabilities(): Promise<ScheduledTaskNotificationCapabilities> {
  const config = await adapterService.getRawConfig('notifications')
  return {
    channels: {
      desktop: true,
      feishu: !!feishuNotificationTarget(config?.feishu),
      telegram: !!telegramNotificationTarget(config?.telegram),
    },
  }
}
