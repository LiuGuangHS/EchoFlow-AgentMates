import { beforeEach, describe, expect, it, vi } from 'vitest'
import { installDesktopNotificationNavigation, openDesktopNotificationTarget } from './desktopNotificationNavigation'
import { browserHost } from './desktopHost/browserHost'
import { notificationServer } from './desktopNotifications'
import { SCHEDULED_TAB_ID, useTabStore } from '../stores/tabStore'
import { createDefaultSessionState, useChatStore } from '../stores/chatStore'
import { useSessionStore } from '../stores/sessionStore'

const initialTabState = useTabStore.getInitialState()
const initialChatState = useChatStore.getInitialState()
const initialSessionState = useSessionStore.getInitialState()

describe('desktopNotificationNavigation', () => {
  beforeEach(() => {
    useTabStore.setState(initialTabState, true)
    useChatStore.setState(initialChatState, true)
    useSessionStore.setState(initialSessionState, true)
  })

  it('opens and connects the session referenced by a notification target', () => {
    const connectToSession = vi.fn()
    useChatStore.setState({ connectToSession })

    openDesktopNotificationTarget({
      type: 'session',
      sessionId: 'session-1',
      title: 'Build fix',
    })

    expect(useTabStore.getState().tabs).toEqual([
      { sessionId: 'session-1', title: 'Build fix', type: 'session', status: 'idle' },
    ])
    expect(useTabStore.getState().activeTabId).toBe('session-1')
    expect(connectToSession).toHaveBeenCalledWith('session-1')
  })

  it('uses the known session title when the notification omits one', () => {
    const connectToSession = vi.fn()
    useSessionStore.setState({
      sessions: [{
        id: 'session-2',
        title: 'Known Session',
        createdAt: '2026-05-06T00:00:00.000Z',
        modifiedAt: '2026-05-06T00:00:00.000Z',
        messageCount: 1,
        projectPath: '/workspace/project',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
    })
    useChatStore.setState({ connectToSession })

    openDesktopNotificationTarget({ type: 'session', sessionId: 'session-2' })

    expect(useTabStore.getState().tabs[0]).toMatchObject({
      sessionId: 'session-2',
      title: 'Known Session',
      type: 'session',
    })
    expect(connectToSession).toHaveBeenCalledWith('session-2')
  })

  it('opens the scheduled tasks tab for scheduled notification targets', () => {
    const connectToSession = vi.fn()
    useChatStore.setState({ connectToSession })

    openDesktopNotificationTarget({ type: 'scheduled' })

    expect(useTabStore.getState().tabs).toEqual([
      { sessionId: SCHEDULED_TAB_ID, title: 'Scheduled Tasks', type: 'scheduled', status: 'idle' },
    ])
    expect(useTabStore.getState().activeTabId).toBe(SCHEDULED_TAB_ID)
    expect(connectToSession).not.toHaveBeenCalled()
  })

  it.each(['  ', SCHEDULED_TAB_ID])('ignores an invalid session route %j without replacing the scheduled tab', sessionId => {
    const connectToSession = vi.fn()
    useChatStore.setState({ connectToSession })
    openDesktopNotificationTarget({ type: 'scheduled' })

    openDesktopNotificationTarget({ type: 'session', sessionId, title: 'Old run' })

    expect(useTabStore.getState().tabs).toEqual([
      { sessionId: SCHEDULED_TAB_ID, title: 'Scheduled Tasks', type: 'scheduled', status: 'idle' },
    ])
    expect(useTabStore.getState().activeTabId).toBe(SCHEDULED_TAB_ID)
    expect(connectToSession).not.toHaveBeenCalled()
  })

  const requestId = 'same-id'
  const target = { type: 'session' as const, sessionId: 'work' }
  const tool = { permissionType: 'tool' as const, requestId, requestInstanceId: 'current', server: notificationServer()! }
  const computer = { permissionType: 'computer_use' as const, requestId, server: tool.server }

  function waiting() {
    const session = createDefaultSessionState()
    session.connectionState = 'connected'
    session.connectionSnapshotReady = true
    session.pendingPermissions = {
      [requestId]: { requestId, requestInstanceId: 'current', toolName: 'Write', input: {} },
    }
    return session
  }

  it.each([
    'resolved', 'submitting', 'replaced', 'disconnected', 'before snapshot',
    'awaiting sync', 'different host', 'same id on a different session', 'different kind',
    'conflicting source', 'legacy resolved', 'mismatched request',
  ])('leaves the active tab and window alone when the approval is %s', async state => {
    const session = waiting()
    if (state === 'resolved' || state === 'legacy resolved') session.pendingPermissions = {}
    if (state === 'conflicting source') session.pendingPermissions![requestId]!.sourceConflict = true
    if (state === 'mismatched request') session.pendingPermissions![requestId]!.requestId = 'other'
    if (state === 'submitting') session.pendingPermissions![requestId]!.submitting = true
    if (state === 'replaced') session.pendingPermissions![requestId]!.requestInstanceId = 'replacement'
    if (state === 'disconnected') session.connectionState = 'disconnected'
    if (state === 'before snapshot') session.connectionSnapshotReady = false
    if (state === 'awaiting sync') session.awaitingReconnectSync = true
    const approval = state === 'different host' ? { ...tool, server: 'https://other.invalid' }
      : state === 'legacy resolved' ? { ...tool, requestInstanceId: undefined }
      : state === 'different kind' ? computer : tool
    const sessionId = state === 'same id on a different session' ? 'other' : target.sessionId
    const connectToSession = vi.fn()
    useChatStore.setState({ sessions: { [sessionId]: session }, connectToSession })
    const previous = window.desktopHost
    const focus = vi.fn().mockResolvedValue(undefined)
    let click!: (payload: unknown) => void
    window.desktopHost = {
      ...browserHost,
      window: { ...browserHost.window, focus },
      notifications: {
        ...browserHost.notifications,
        onAction: async handler => {
          click = handler
          return () => {}
        },
      },
    }
    const uninstall = await installDesktopNotificationNavigation()
    try {
      click({ target: JSON.stringify({ ...target, approval }) })
      expect(focus).not.toHaveBeenCalled()
      expect(useTabStore.getState().tabs).toHaveLength(0)
      expect(connectToSession).not.toHaveBeenCalled()
    } finally {
      uninstall()
      window.desktopHost = previous
    }
  })

  it('accepts a synchronized pending approval even when a different request is primary', () => {
    const connectToSession = vi.fn()
    const session = waiting()
    session.pendingPermission = { requestId: 'other', toolName: 'Read', input: {} }
    useChatStore.setState({ sessions: { work: session }, connectToSession })
    openDesktopNotificationTarget({ ...target, approval: tool })
    expect(useTabStore.getState().activeTabId).toBe('work')
    expect(connectToSession).toHaveBeenCalledExactlyOnceWith('work')
  })

  it('uses the legacy pending fields and checks Computer Use separately', () => {
    const connectToSession = vi.fn()
    const session = waiting()
    session.pendingPermissions = {}
    session.pendingPermission = { requestId, toolName: 'Read', input: {} }
    session.pendingComputerUsePermission = {
      requestId, request: { requestId, reason: 'Read', apps: [], requestedFlags: {}, screenshotFiltering: 'native' },
    }
    useChatStore.setState({ sessions: { work: session }, connectToSession })
    openDesktopNotificationTarget({ ...target, approval: { ...tool, requestInstanceId: undefined } })
    openDesktopNotificationTarget({ ...target, approval: computer })
    expect(connectToSession).toHaveBeenCalledTimes(2)
    session.pendingComputerUsePermission.submitting = true
    openDesktopNotificationTarget({ ...target, approval: computer })
    openDesktopNotificationTarget({ ...target, approval: tool })
    expect(connectToSession).toHaveBeenCalledTimes(2)
  })
})
