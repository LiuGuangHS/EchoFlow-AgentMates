import { parseConnectionInput, queueIncomingConnection } from '../core/connection'
import { queueNotificationApproval } from '../core/approvalHandoff'

// Live Activity and Android duty buttons enter through the native URL, outside Expo Notifications.
const notificationLinks = new Map<string, string>()

function notificationPath(url: URL, path: string, initial: boolean) {
  const chat = /^\/chat\/([^/]+)$/.exec(url.pathname)
  const params = url.searchParams
  if (!chat || url.host || (!params.has('notificationAction') && !params.has('notificationTap') &&
      !params.has('requestInstanceId'))) return path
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
