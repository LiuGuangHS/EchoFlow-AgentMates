import { getBaseUrl } from '../api/client'
import { connectionSignal } from '../api/connectionLifetime'
import { useSettingsStore } from '../stores/settingsStore'
import { getDesktopHost, type DesktopHostUnlisten, type NotificationPermissionState } from './desktopHost'
import { randomRequestId } from './requestId'

const DEFAULT_COOLDOWN_MS = 750
// Keep recent deduplication and ID-only click fallbacks without retaining
// every turn for the lifetime of the desktop. Payloads also embed their target.
const NOTIFICATION_HISTORY_LIMIT = 1024

type Approval = {
  permissionType: 'tool' | 'computer_use'
  requestId: string
  requestInstanceId?: string
}

export type DesktopNotificationOptions = {
  title: string
  body?: string
  dedupeKey?: string
  cooldownScope?: string
  cooldownMs?: number
  requestAttention?: boolean
  scheduledOwner?: AbortSignal
  approval?: Approval
  target?: DesktopNotificationTarget
}

export type DesktopNotificationTarget =
  | { type: 'session'; sessionId: string; title?: string; approval?: Approval & { server: string } }
  | { type: 'scheduled' }

type NativeTarget = DesktopNotificationTarget & { scheduledConnection?: string }

type NativeNotificationPayload = {
  title: string
  body?: string
  id?: number
  extra?: Record<string, unknown>
  target?: DesktopNotificationTarget
}

type NativeNotificationSender = (options: NativeNotificationPayload) => Promise<boolean> | boolean
export type DesktopNotificationPermission = NotificationPermissionState

const TARGET_EXTRA_KEY = 'agentMatesTarget'
const notifiedKeys = new Set<string>()
const pendingKeys = new Set<string>()
const lastNotificationAtByScope = new Map<string, number>()
const pendingCooldownScopes = new Set<string>()
const notificationTargetById = new Map<number, DesktopNotificationTarget>()
let scheduledClickOwner: { signal: AbortSignal; id: string } | undefined
let overrideNativeNotificationSender: NativeNotificationSender | null = null
let nextNotificationId = 1

function trimNotificationHistory<T>(history: Set<T> | Map<T, unknown>): void {
  while (history.size > NOTIFICATION_HISTORY_LIMIT) {
    const oldest = history.keys().next()
    if (oldest.done) break
    history.delete(oldest.value)
  }
}

export function getDesktopNotificationPlatform(): 'darwin' | 'win32' | 'linux' | 'unknown' {
  const platform = typeof navigator !== 'undefined' ? navigator.platform.toLowerCase() : ''
  const userAgent = typeof navigator !== 'undefined' ? navigator.userAgent.toLowerCase() : ''
  if (platform.includes('mac')) return 'darwin'
  if (platform.includes('win')) return 'win32'
  if (platform.includes('linux')) return 'linux'
  if (userAgent.includes('mac')) return 'darwin'
  if (userAgent.includes('win')) return 'win32'
  if (userAgent.includes('linux')) return 'linux'
  return 'unknown'
}

function isNotificationTarget(value: unknown): value is DesktopNotificationTarget {
  if (!value || typeof value !== 'object') return false
  const target = value as Partial<DesktopNotificationTarget>
  if (target.type === 'scheduled') return true
  if (target.type === 'session') {
    const approval = target.approval
    if (approval !== undefined && (!approval ||
      (approval.permissionType !== 'tool' && approval.permissionType !== 'computer_use') ||
      typeof approval.requestId !== 'string' || !approval.requestId ||
      typeof approval.server !== 'string' || !approval.server ||
      (approval.requestInstanceId !== undefined && (typeof approval.requestInstanceId !== 'string' || !approval.requestInstanceId))
    )) return false
    return typeof target.sessionId === 'string' && target.sessionId.length > 0 &&
      (target.title === undefined || typeof target.title === 'string')
  }
  return false
}

// Runs and inbox reminders can share session IDs across hosts. Keep the connection
// identity on every native payload (including JSON and ID fallback)
// without sending server addresses or credentials to the notification bridge.
function nativeTarget(target: DesktopNotificationTarget, signal?: AbortSignal): NativeTarget {
  if (!signal) return target
  if (scheduledClickOwner?.signal !== signal) scheduledClickOwner = { signal, id: randomRequestId() }
  return { ...target, scheduledConnection: scheduledClickOwner.id }
}

function parseTargetJson(value: unknown): DesktopNotificationTarget | null {
  if (typeof value !== 'string' || !value.trim()) return null
  try {
    const parsed = JSON.parse(value) as unknown
    return isNotificationTarget(parsed) ? parsed : null
  } catch {
    return null
  }
}

function notificationTargetFromPayload(payload: unknown): NativeTarget | null {
  if (isNotificationTarget(payload)) return payload
  const jsonTarget = parseTargetJson(payload)
  if (jsonTarget) return jsonTarget

  if (!payload || typeof payload !== 'object') return null
  const record = payload as Record<string, unknown>
  const id = typeof record.id === 'number' ? record.id : null
  const cachedTarget = id !== null ? notificationTargetById.get(id) : null
  if (id !== null) notificationTargetById.delete(id)

  const directTarget = notificationTargetFromPayload(record.target)
  if (directTarget) return directTarget

  const eventPayloadTarget = notificationTargetFromPayload(record.payload)
  if (eventPayloadTarget) return eventPayloadTarget

  const extra = record.extra && typeof record.extra === 'object'
    ? record.extra as Record<string, unknown>
    : null
  const extraTarget = extra ? notificationTargetFromPayload(extra[TARGET_EXTRA_KEY]) : null
  if (extraTarget) return extraTarget

  const data = record.data && typeof record.data === 'object'
    ? record.data as Record<string, unknown>
    : null
  const dataTarget = data ? notificationTargetFromPayload(data[TARGET_EXTRA_KEY]) : null
  if (dataTarget) return dataTarget

  return cachedTarget ?? null
}

function buildNativeNotificationPayload(options: NativeNotificationPayload): NativeNotificationPayload {
  const payload = { ...options }

  if (options.target) {
    const id = nextNotificationId++
    notificationTargetById.set(id, options.target)
    trimNotificationHistory(notificationTargetById)
    payload.id = id
    payload.extra = { ...options.extra, [TARGET_EXTRA_KEY]: JSON.stringify(options.target) }
  }

  return payload
}

export async function getDesktopNotificationPermission(): Promise<DesktopNotificationPermission> {
  try {
    return await getDesktopHost().notifications.permissionState()
  } catch {
    return 'unsupported'
  }
}

export async function requestDesktopNotificationPermission(): Promise<DesktopNotificationPermission> {
  try {
    return await getDesktopHost().notifications.requestPermission()
  } catch {
    return 'unsupported'
  }
}

export async function openDesktopNotificationSettings(): Promise<boolean> {
  try {
    return await getDesktopHost().notifications.openSettings()
  } catch {
    return false
  }
}

async function sendNativeNotification(options: NativeNotificationPayload, releasePending: () => void): Promise<boolean> {
  const { notifications } = getDesktopHost()
  // An off/on cycle or a replacement connection retires this permission check,
  // even if the host never replies. Once submitted, the native result owns dedupe.
  const owner = connectionSignal()
  let revoked = false
  let cancel!: () => void
  const cancellation = new Promise<void>(resolve => {
    cancel = () => {
      revoked = true
      releasePending()
      resolve()
    }
  })
  const unsubscribe = useSettingsStore.subscribe(state => {
    if (!state.desktopNotificationsEnabled) cancel()
  })
  owner.addEventListener('abort', cancel)
  try {
    const result = await Promise.race([notifications.permissionState(), cancellation])
    if (revoked || result !== 'granted') return false
  } finally {
    owner.removeEventListener('abort', cancel)
    unsubscribe()
  }

  const payload = buildNativeNotificationPayload(options)
  let sent = false
  try {
    sent = (await notifications.send(payload)) !== false
    return sent
  } finally {
    if (!sent && payload.id !== undefined) notificationTargetById.delete(payload.id)
  }
}

async function requestWindowAttention(): Promise<boolean> {
  try {
    await getDesktopHost().window.requestAttention()
    return true
  } catch {
    return false
  }
}

export async function installDesktopNotificationClickListener(
  onTarget: (target: DesktopNotificationTarget) => boolean | void,
): Promise<() => void> {
  const host = getDesktopHost()
  async function focusCurrentWindow() {
    try {
      await host.window.focus()
    } catch {
      // Focus is best effort. A click can still navigate to its target.
    }
  }

  let unlisten: DesktopHostUnlisten | undefined
  try {
    unlisten = await host.notifications.onAction(payload => {
      const received = notificationTargetFromPayload(payload)
      if (!received) return
      const { scheduledConnection, ...target } = received
      if (scheduledConnection !== undefined && (!scheduledClickOwner || scheduledClickOwner.signal.aborted ||
          scheduledConnection !== scheduledClickOwner.id)) return
      if (onTarget(target) === false) return
      void focusCurrentWindow()
      void host.notifications.ackAction({ target, payload }).catch(() => {})
    })
  } catch {
    // A host without action support can still send notifications.
  }

  return () => {
    unlisten?.()
    unlisten = undefined
  }
}

type Completion = (sessionId: string, key: string) => void
const completionListeners = new Set<Completion>()

export function onCompletion(listener: Completion) {
  completionListeners.add(listener)
  return () => { completionListeners.delete(listener) }
}

export function notificationServer(): string | null {
  try {
    const url = new URL(getBaseUrl())
    return url.origin + url.pathname.replace(/\/+$/, '')
  } catch {
    return null
  }
}

export async function notifyDesktop(options: DesktopNotificationOptions): Promise<boolean> {
  const scheduledOwner = options.scheduledOwner ??
    (options.dedupeKey?.startsWith('scheduled-task:') ? connectionSignal() : undefined)
  if (scheduledOwner && scheduledOwner !== connectionSignal()) return false

  // A local chime and unread state are independent of OS notification permission.
  if (options.cooldownScope === 'agent-completion' && options.target?.type === 'session' && options.dedupeKey) {
    for (const listener of completionListeners) listener(options.target.sessionId, options.dedupeKey)
  }
  if (!useSettingsStore.getState().desktopNotificationsEnabled) {
    return false
  }

  const { approval, target } = options
  const server = options.cooldownScope === 'permission-prompt' && target?.type === 'session'
    ? notificationServer() : undefined
  if (server === null) return false
  const approvalKey = server && target?.type === 'session' && options.dedupeKey
    ? JSON.stringify([server, target.sessionId, options.dedupeKey, approval?.requestInstanceId])
    : undefined
  // Only the main process sees asynchronous OS failures and all renderer windows.
  const nativeApproval = !!approvalKey && !overrideNativeNotificationSender && getDesktopHost().kind === 'electron'
  const dedupeKey = approvalKey ?? options.dedupeKey
  const cooldownScope = nativeApproval ? undefined : options.cooldownScope
  if (dedupeKey && (notifiedKeys.has(dedupeKey) || pendingKeys.has(dedupeKey))) {
    return false
  }

  if (cooldownScope) {
    const now = Date.now()
    const lastNotificationAt = lastNotificationAtByScope.get(cooldownScope) ?? 0
    if (pendingCooldownScopes.has(cooldownScope) || now - lastNotificationAt < (options.cooldownMs ?? DEFAULT_COOLDOWN_MS)) {
      return false
    }
    pendingCooldownScopes.add(cooldownScope)
  }

  if (dedupeKey) pendingKeys.add(dedupeKey)

  // A fresh notification can reuse both slots before the cancelled promise settles.
  let pending = true
  function releasePending() {
    if (!pending) return
    pending = false
    if (dedupeKey) pendingKeys.delete(dedupeKey)
    if (cooldownScope) pendingCooldownScopes.delete(cooldownScope)
  }

  if (options.requestAttention && !nativeApproval) {
    void requestWindowAttention()
  }

  try {
    const destination = approval && target?.type === 'session' && server
      ? { ...target, approval: { ...approval, server } }
      : target
    const clickTarget = destination && nativeTarget(destination, scheduledOwner)
    const payload = {
      title: options.title,
      body: options.body,
      ...(clickTarget && { target: clickTarget }),
      ...(clickTarget?.scheduledConnection && { extra: { agentMatesScheduled: true } }),
      ...(nativeApproval && { extra: {
        agentMatesApprovalKey: approvalKey,
        agentMatesApprovalCooldownMs: options.cooldownMs ?? DEFAULT_COOLDOWN_MS,
      } }),
    }
    const sent = await (overrideNativeNotificationSender
      ? overrideNativeNotificationSender(payload)
      : sendNativeNotification(payload, releasePending))
    if (sent && nativeApproval && options.requestAttention) void requestWindowAttention()
    if (sent && dedupeKey && !nativeApproval) {
      notifiedKeys.add(dedupeKey)
      trimNotificationHistory(notifiedKeys)
    }
    if (sent && cooldownScope) {
      lastNotificationAtByScope.set(cooldownScope, Date.now())
      trimNotificationHistory(lastNotificationAtByScope)
    }
    if (!sent && pending && !nativeApproval && typeof console !== 'undefined') {
      console.warn('[desktopNotifications] native notification permission was not granted')
    }
    return sent
  } catch (err) {
    if (typeof console !== 'undefined') {
      console.warn('[desktopNotifications] failed to send native notification:', err)
    }
    return false
  } finally {
    releasePending()
  }
}

export function resetDesktopNotificationsForTests(): void {
  notifiedKeys.clear()
  pendingKeys.clear()
  lastNotificationAtByScope.clear()
  pendingCooldownScopes.clear()
  notificationTargetById.clear()
  scheduledClickOwner = undefined
  overrideNativeNotificationSender = null
  nextNotificationId = 1
}

export function setNativeNotificationSenderForTests(sender: NativeNotificationSender | null): void {
  overrideNativeNotificationSender = sender
}
