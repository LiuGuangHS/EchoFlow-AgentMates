import type { DesktopNotificationOptions, NotificationPermissionState } from '../../src/lib/desktopHost/types'

export type ElectronNotificationInstance = {
  show(): void
  on(event: 'click' | 'close' | 'failed', handler: () => void): ElectronNotificationInstance
}

export type ElectronNotificationConstructor = {
  new(options: { title: string, body?: string, icon?: string }): ElectronNotificationInstance
  isSupported(): boolean
}

const activeNotifications = new Set<ElectronNotificationInstance>()
// A click or dismissal can leave the approval pending across renderer reloads.
// Keep only recent delivery identities, without retaining finished notifications.
const recentApprovals = new Map<string, symbol>()
const APPROVAL_HISTORY_LIMIT = 1024
let lastApproval: { at: number, delivery: symbol } | undefined

export function validateNotificationOptions(value: unknown): value is DesktopNotificationOptions {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.title === 'string'
    && record.title.trim().length > 0
    && (record.body === undefined || typeof record.body === 'string')
    && (record.icon === undefined || typeof record.icon === 'string')
    && (record.id === undefined || typeof record.id === 'number')
    && (record.extra === undefined || (typeof record.extra === 'object' && record.extra !== null && !Array.isArray(record.extra)))
}

export function notificationPermissionState(
  NotificationClass: ElectronNotificationConstructor,
): NotificationPermissionState {
  return NotificationClass.isSupported() ? 'granted' : 'denied'
}

export function requestNotificationPermission(
  NotificationClass: ElectronNotificationConstructor,
): NotificationPermissionState {
  return notificationPermissionState(NotificationClass)
}

export function notificationSettingsUrl(platform: NodeJS.Platform): string | null {
  switch (platform) {
    case 'darwin':
      return 'x-apple.systempreferences:com.apple.preference.notifications'
    case 'win32':
      return 'ms-settings:notifications'
    default:
      return null
  }
}

export function sendDesktopNotification({
  NotificationClass,
  options,
  onAction,
  onLifecycle,
}: {
  NotificationClass: ElectronNotificationConstructor
  options: unknown
  onAction: (payload: unknown) => void
  onLifecycle?: (event: 'close' | 'failed') => void
}): boolean {
  if (!validateNotificationOptions(options)) {
    throw new Error('Invalid Electron notification payload')
  }
  if (!NotificationClass.isSupported()) return false

  const key = options.extra?.agentMatesApprovalKey
  const approvalKey = typeof key === 'string' && key ? key : undefined
  if (approvalKey && recentApprovals.has(approvalKey)) return false
  // A replay must finish its identity check before competing with a new prompt.
  const cooldown = options.extra?.agentMatesApprovalCooldownMs
  if (approvalKey && lastApproval && typeof cooldown === 'number') {
    const elapsed = Date.now() - lastApproval.at
    if (elapsed >= 0 && elapsed < cooldown) return false
  }

  const notification = new NotificationClass({
    title: options.title,
    body: options.body,
    icon: options.icon,
  })

  activeNotifications.add(notification)
  const cleanup = () => {
    activeNotifications.delete(notification)
  }
  const delivery = Symbol()
  let clicked = false
  let deliveryFailed = false
  const failed = () => {
    deliveryFailed = true
    if (approvalKey && recentApprovals.get(approvalKey) === delivery) recentApprovals.delete(approvalKey)
    if (lastApproval?.delivery === delivery) lastApproval = undefined
    cleanup()
  }
  notification.on('click', () => {
    if (clicked || deliveryFailed) return
    clicked = true
    cleanup()
    onAction({
      id: options.id,
      extra: options.extra,
      target: options.target,
      action: 'click',
    })
  })
  notification.on('close', () => {
    onLifecycle?.('close')
    cleanup()
  })
  notification.on('failed', () => {
    if (clicked || deliveryFailed) return
    failed()
    onLifecycle?.('failed')
  })
  if (approvalKey) {
    recentApprovals.set(approvalKey, delivery)
    lastApproval = { at: Date.now(), delivery }
    if (recentApprovals.size > APPROVAL_HISTORY_LIMIT) {
      recentApprovals.delete(recentApprovals.keys().next().value!)
    }
  }
  try {
    notification.show()
  } catch (error) {
    failed()
    throw error
  }
  return !deliveryFailed
}
