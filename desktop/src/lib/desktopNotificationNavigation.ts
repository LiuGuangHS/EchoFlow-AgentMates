import { approvalConnectionReady, getActionablePermission, useChatStore } from '../stores/chatStore'
import { useSessionStore } from '../stores/sessionStore'
import { isSessionTabId } from '../stores/tabClose'
import { SCHEDULED_TAB_ID, useTabStore } from '../stores/tabStore'
import {
  installDesktopNotificationClickListener,
  notificationServer,
  type DesktopNotificationTarget,
} from './desktopNotifications'

const SCHEDULED_TAB_TITLE = 'Scheduled Tasks'

function canOpenSession(target: Extract<DesktopNotificationTarget, { type: 'session' }>): boolean {
  const { sessionId, approval } = target
  if (!approval) return true
  const session = useChatStore.getState().sessions[sessionId]
  if (!session || approval.server !== notificationServer()) return false
  if (approval.permissionType === 'computer_use') {
    if (!approvalConnectionReady(session)) return false
    const pending = session.pendingComputerUsePermissions?.[approval.requestId] ?? session.pendingComputerUsePermission
    return pending?.requestId === approval.requestId && !pending.submitting
  }
  const pending = getActionablePermission(session, approval.requestId)
  return pending !== undefined && pending.requestInstanceId === approval.requestInstanceId
}

export function openDesktopNotificationTarget(target: DesktopNotificationTarget): boolean {
  if (target.type === 'scheduled') {
    useTabStore.getState().openTab(SCHEDULED_TAB_ID, SCHEDULED_TAB_TITLE, 'scheduled')
    return true
  }
  if (target.sessionId.trim() !== target.sessionId || !isSessionTabId(target.sessionId)) return false
  if (!canOpenSession(target)) return false

  const knownTitle = useSessionStore
    .getState()
    .sessions
    .find((session) => session.id === target.sessionId)
    ?.title
  useTabStore.getState().openTab(target.sessionId, target.title || knownTitle || 'Session', 'session')
  useChatStore.getState().connectToSession(target.sessionId)
  return true
}

export function installDesktopNotificationNavigation(): Promise<() => void> {
  return installDesktopNotificationClickListener(openDesktopNotificationTarget)
}
