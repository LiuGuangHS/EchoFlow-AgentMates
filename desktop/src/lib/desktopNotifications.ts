import { getBaseUrl } from '../api/client'
import { connectionSignal } from '../api/connectionLifetime'
import { useSettingsStore } from '../stores/settingsStore'
import { getDesktopHost } from './desktopHost'
import { randomRequestId } from './requestId'

const DEFAULT_COOLDOWN_MS = 750
// Keep recent deduplication and ID-only plugin click fallbacks without retaining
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
export type DesktopNotificationPermission = NotificationPermission | 'unsupported'
type PluginPermissionState = DesktopNotificationPermission | 'prompt' | 'prompt-with-rationale'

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

function readBrowserNotificationPermission(): DesktopNotificationPermission {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'unsupported'
  }
  return window.Notification.permission
}

function detectPlatform(): 'darwin' | 'win32' | 'linux' | 'unknown' {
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

export function getDesktopNotificationPlatform(): 'darwin' | 'win32' | 'linux' | 'unknown' {
  return detectPlatform()
}

function getNotificationSettingsUrl(): string | null {
  switch (detectPlatform()) {
    case 'darwin':
      return 'x-apple.systempreferences:com.apple.preference.notifications'
    case 'win32':
      return 'ms-settings:notifications'
    default:
      return null
  }
}

function normalizePermission(value: unknown): DesktopNotificationPermission {
  if (value === true) return 'granted'
  if (value === false) return 'denied'
  if (value === null) return 'default'
  if (value === 'prompt' || value === 'prompt-with-rationale') return 'default'
  return ['default', 'denied', 'granted', 'unsupported'].includes(value as string)
    ? value as DesktopNotificationPermission
    : 'unsupported'
}

async function invokeWindowsNotificationPermissionState(): Promise<DesktopNotificationPermission | null> {
  if (detectPlatform() !== 'win32') return null

  try {
    const granted = await getDesktopHost().commands.invoke<boolean | null>('plugin:notification|is_permission_granted')
    return normalizePermission(granted)
  } catch (err) {
    if (typeof console !== 'undefined') {
      console.warn('[desktopNotifications] failed to read Windows notification permission:', err)
    }
    return 'unsupported'
  }
}

async function invokeWindowsNotificationPermissionRequest(): Promise<DesktopNotificationPermission | null> {
  if (detectPlatform() !== 'win32') return null

  try {
    const permission = await getDesktopHost().commands.invoke<PluginPermissionState>('plugin:notification|request_permission')
    return normalizePermission(permission)
  } catch (err) {
    if (typeof console !== 'undefined') {
      console.warn('[desktopNotifications] failed to request Windows notification permission:', err)
    }
    return 'unsupported'
  }
}

async function invokeMacNotificationPermissionState(): Promise<DesktopNotificationPermission | null> {
  if (detectPlatform() !== 'darwin') return null

  try {
    const permission = await getDesktopHost().commands.invoke<DesktopNotificationPermission>('macos_notification_permission_state')
    return ['default', 'denied', 'granted', 'unsupported'].includes(permission) ? permission : 'unsupported'
  } catch (err) {
    if (typeof console !== 'undefined') {
      console.warn('[desktopNotifications] failed to read macOS notification permission:', err)
    }
    return 'unsupported'
  }
}

async function invokeMacNotificationPermissionRequest(): Promise<DesktopNotificationPermission | null> {
  if (detectPlatform() !== 'darwin') return null

  try {
    const permission = await getDesktopHost().commands.invoke<DesktopNotificationPermission>('macos_request_notification_permission')
    return ['default', 'denied', 'granted', 'unsupported'].includes(permission) ? permission : 'unsupported'
  } catch (err) {
    if (typeof console !== 'undefined') {
      console.warn('[desktopNotifications] failed to request macOS notification permission:', err)
    }
    return 'unsupported'
  }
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
// identity on every native payload (including macOS JSON and ID fallback)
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

async function sendMacNotification(options: NativeNotificationPayload): Promise<boolean> {
  try {
    const target = options.target ? JSON.stringify(options.target) : undefined
    const sent = await getDesktopHost().commands.invoke<boolean>('macos_send_notification', {
      ...options,
      ...(target ? { target } : {}),
    })
    return typeof sent === 'boolean' ? sent : false
  } catch (err) {
    if (typeof console !== 'undefined') {
      console.warn('[desktopNotifications] failed to send macOS native notification:', err)
    }
    return false
  }
}

export async function getDesktopNotificationPermission(): Promise<DesktopNotificationPermission> {
  const macPermission = await invokeMacNotificationPermissionState()
  if (macPermission) return macPermission

  const windowsPermission = await invokeWindowsNotificationPermissionState()
  if (windowsPermission) return windowsPermission

  try {
    const permission = await getDesktopHost().notifications.permissionState()
    if (permission === 'granted') return 'granted'
  } catch {
    // Fall back to the Web Notification permission state below.
  }
  return readBrowserNotificationPermission()
}

export async function requestDesktopNotificationPermission(): Promise<DesktopNotificationPermission> {
  const macPermission = await invokeMacNotificationPermissionRequest()
  if (macPermission) return macPermission

  const windowsPermission = await invokeWindowsNotificationPermissionRequest()
  if (windowsPermission) return windowsPermission

  try {
    return await getDesktopHost().notifications.requestPermission()
  } catch {
    return readBrowserNotificationPermission()
  }
}

export async function openDesktopNotificationSettings(): Promise<boolean> {
  const url = getNotificationSettingsUrl()
  if (!url) return false

  const platform = detectPlatform()
  if (platform === 'darwin') {
    try {
      const opened = await getDesktopHost().commands.invoke<boolean>('macos_open_notification_settings')
      if (opened) return true
    } catch {
      // Fall back to shell.open/window.open below.
    }
  }

  if (platform === 'win32') {
    try {
      const opened = await getDesktopHost().commands.invoke<boolean>('open_windows_notification_settings')
      if (opened) return true
    } catch {
      // Fall back to shell.open/window.open below.
    }
  }

  try {
    await getDesktopHost().shell.open(url)
    return true
  } catch {
    try {
      window.open(url, '_blank', 'noopener,noreferrer')
      return true
    } catch {
      return false
    }
  }
}

async function sendNativeNotification(options: NativeNotificationPayload, releasePending: () => void): Promise<boolean> {
  const platform = detectPlatform()
  if (platform === 'darwin') return sendMacNotification(options)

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
    const permission = platform === 'win32'
      ? invokeWindowsNotificationPermissionState()
      : getDesktopHost().notifications.permissionState()
    const result = await Promise.race([permission, cancellation])
    if (revoked || result !== 'granted') return false
  } finally {
    owner.removeEventListener('abort', cancel)
    unsubscribe()
  }

  const payload = buildNativeNotificationPayload(options)
  try {
    // Electron explicitly rejects a duplicate or unsupported notification.
    // The browser host resolves successful sends without a return value.
    const sent = await getDesktopHost().notifications.send(payload)
    if (sent === false) {
      if (payload.id !== undefined) notificationTargetById.delete(payload.id)
      return false
    }
  } catch (err) {
    if (payload.id !== undefined) notificationTargetById.delete(payload.id)
    throw err
  }
  return true
}

async function requestWindowAttention(): Promise<boolean> {
  try {
    await getDesktopHost().window.requestAttention()
    return true
  } catch {
    return false
  }
}

async function focusCurrentWindow(): Promise<void> {
  try {
    await getDesktopHost().window.focus()
  } catch {
    // Best effort only: the notification target can still be opened in the UI.
  }
}

export async function installDesktopNotificationClickListener(
  onTarget: (target: DesktopNotificationTarget) => boolean | void,
): Promise<() => void> {
  const cleanups: Array<() => void> = []
  const handlePayload = (payload: unknown) => {
    const received = notificationTargetFromPayload(payload)
    if (!received) return
    const { scheduledConnection, ...target } = received
    if (scheduledConnection !== undefined && (!scheduledClickOwner || scheduledClickOwner.signal.aborted ||
        scheduledConnection !== scheduledClickOwner.id)) return
    if (onTarget(target) === false) return
    void focusCurrentWindow()
    void getDesktopHost().notifications.ackAction({ target, payload }).catch(() => {})
  }

  try {
    const unlisten = await getDesktopHost().events.listen<unknown>('desktop-notification-clicked', handlePayload)
    cleanups.push(unlisten)
  } catch {
    // Non-Tauri browser tests and unsupported runtimes do not expose native events.
  }

  try {
    const unlisten = await getDesktopHost().notifications.onAction(handlePayload)
    cleanups.push(unlisten)
  } catch {
    // The desktop plugin does not expose click actions on every platform.
  }

  return () => {
    for (const cleanup of cleanups.splice(0)) cleanup()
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
