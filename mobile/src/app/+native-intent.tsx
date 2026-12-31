import { parseConnectionInput, queueIncomingConnection } from '../core/connection'
import { queueNotificationApproval } from '../core/approvalHandoff'
import { hasDutyTap, rememberDutyTap, scheduledResponseKey } from '../core/notifications'
import { isPhoneWorkspaceSession } from '../../../src/shared/phoneWorkspace'

// Live Activity and Android duty buttons enter through the native URL, outside Expo Notifications.
const notificationLinks = new Map<string, string>()

function dutyResultPath(
  path: string, initial: boolean, hostId: string, sessionId: string, protocol: string,
  eventType: string, runId?: string,
) {
  const native = `/chat/${sessionId}?host=${hostId}`
  if (!isPhoneWorkspaceSession(sessionId)) return native
  // The same delivery can be read at launch and then arrive as a URL event.
  // A falsy live redirect stops Expo Router from also pushing the native chat.
  const live = initial === false
  const key = runId ? scheduledResponseKey(hostId, sessionId, runId) : path
  if (hasDutyTap(protocol, key)) return live ? '' : native
  rememberDutyTap(protocol, key)
  if (!live) return native
  try {
    // Resolve the current owner synchronously. Cold links must work before native modules load.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { openDutyResult } = require('../state/NotificationBridge') as typeof import('../state/NotificationBridge')
    return openDutyResult?.(hostId, sessionId, protocol, eventType, runId) ? '' : native
  } catch {
    // Keep the native chat destination if the workspace closes mid-handoff.
    return native
  }
}

function notificationPath(url: URL, path: string, initial: boolean) {
  const chat = /^\/chat\/([^/]+)$/.exec(url.pathname)
  const params = url.searchParams
  if (!chat || url.host) return path
  // URL parsing can normalize a different path into /chat/. Match the original DutyService URI too.
  const result = /^\?host=([\w-]{1,100})&dutyResult=(completed|error)&dutyId=[\w-]{1,100}(?:&dutyRun=([\w-]{1,200}))?$/.exec(url.search)
  if (result && path === `${url.protocol}//${url.pathname}${url.search}`) {
    return dutyResultPath(path, initial, result[1], chat[1], url.protocol, result[2], result[3])
  }
  if (!params.has('notificationAction') && !params.has('notificationTap') && !params.has('requestInstanceId')) return path
  const hostId = params.get('host')
  const requestId = params.get('requestId')
  const requestInstanceId = params.get('requestInstanceId') ?? undefined
  const action = params.get('notificationAction')
  const exact = !url.hash && (requestInstanceId === undefined
    ? [...params].length === 3
    : [...params].length === 4 && !!requestInstanceId.trim() && requestInstanceId.length <= 200)
  params.delete('requestInstanceId')
  params.delete('notificationTap')
  params.delete('notificationAction')
  if (exact && hostId && requestId && (action === 'allow' || action === 'deny')) {
    const sessionId = decodeURIComponent(chat[1])
    const key = JSON.stringify([hostId, sessionId, requestId, requestInstanceId, action])
    // Re-reading the launch URL must reuse its spent key. A new URL event is a new tap.
    const previous = initial ? notificationLinks.get(key) : undefined
    const token = previous ?? queueNotificationApproval({ hostId, sessionId, requestId, requestInstanceId, action })
    if (token) {
      notificationLinks.set(key, token)
      if (notificationLinks.size > 256) notificationLinks.delete(notificationLinks.keys().next().value!)
      params.set('notificationTap', token)
    }
  }
  return url.pathname + url.search
}

/** 冷启动和已打开时都先路由到连接页，避免旧 scheme 被当成不存在的页面。 */
export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }): string {
  if (!/^codemobile:/i.test(path) && !/^agentmates-standalone:\/\/\/chat\//i.test(path)) return path
  try {
    const url = new URL(path)
    if (url.protocol !== 'codemobile:' || (!url.searchParams.has('serverUrl') && !url.searchParams.has('h5Token')))
      return notificationPath(url, path, initial)
    parseConnectionInput(path)
    return `/connect?incoming=${queueIncomingConnection(path)}`
  } catch {
    return '/connect?invalidLink=1'
  }
}
