import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { endConnection } from '@/api/connectionLifetime'
import { sessionsApi } from '@/api/sessions'
import { createDefaultSessionState, useChatStore } from '@/stores/chatStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useTabStore } from '@/stores/tabStore'
import { useTeamPlanStore } from '@/stores/teamPlanStore'
import { useTrajectoryViewStore } from '@/stores/trajectoryViewStore'
import { useUIStore } from '@/stores/uiStore'
import { useWorkspaceChatContextStore } from '@/stores/workspaceChatContextStore'
import type { SessionListItem } from '@/types/session'
import { permissionDecision, teamPlanDecision } from '../../../../src/shared/sessionAttentionSnapshot'
import { taskInboxItem } from './taskInboxModel'
import { useOpenInboxTask } from './useOpenInboxTask'

const session: SessionListItem = {
  id: 'target', title: 'One', createdAt: '2026-01-01', modifiedAt: '2026-01-02', messageCount: 14,
  workDir: '/repo', workDirExists: true, projectPath: '/repo',
}
const { id } = session
const request = { requestId: 'r', requestInstanceId: 'instance', toolUseId: 't', toolName: 'Write', input: {} }
const permission = permissionDecision(request)
const target = taskInboxItem({ now: Date.now(), session, reviewCount: 0, running: false })
const connect = vi.fn()

function syncedCard(instance = request.requestInstanceId) {
  const card = { ...request, requestInstanceId: instance }
  return {
    ...createDefaultSessionState(), connectionState: 'connected' as const, connectionSnapshotReady: true,
    pendingPermission: card, pendingPermissions: { r: card },
  }
}

beforeEach(() => {
  connect.mockClear()
  useChatStore.setState({ connectToSession: connect, sessions: {} })
  useTabStore.setState({ activeTabId: null, tabs: [] })
  useSessionStore.setState({ sessions: [session], historicalSessionIds: new Set() })
  useTrajectoryViewStore.setState({ nav: null, modes: {}, opened: {} })
  useTeamPlanStore.setState({ bySession: {}, reviewTarget: undefined })
  vi.spyOn(useUIStore.getState(), 'addToast').mockImplementation(() => {})
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  useChatStore.setState(useChatStore.getInitialState(), true)
  useSessionStore.setState(useSessionStore.getInitialState(), true)
  useTabStore.setState(useTabStore.getInitialState(), true)
  endConnection()
})

describe('open an inbox task', () => {
  it('waits for reconnect synchronization before revealing the synthetic card in a cold chat', async () => {
    const { result } = renderHook(() => useOpenInboxTask())
    useTrajectoryViewStore.getState().setMode(id, 'trajectory')
    useSessionStore.setState({ sessions: [] })
    const getSummary = vi.spyOn(sessionsApi, 'getSummary').mockResolvedValue(session)
    await act(async () => result.current(target, permission))
    expect(getSummary).toHaveBeenCalledOnce()
    expect(useTabStore.getState().activeTabId).toBe(id)
    expect(connect).toHaveBeenCalledExactlyOnceWith(id)
    useChatStore.setState({ sessions: { [id]: { ...syncedCard(), awaitingReconnectSync: true } } })
    expect(useTrajectoryViewStore.getState().nav).toBeNull()
    expect(useTrajectoryViewStore.getState().modes[id]).toBe('trajectory')
    useChatStore.setState({ sessions: { [id]: syncedCard() } })
    expect(useTrajectoryViewStore.getState().modes[id]).toBe('chat')
    expect(useTrajectoryViewStore.getState().nav).toMatchObject({
      to: 'chat', sessionId: id, target: { permission: { requestId: 'r', requestInstanceId: 'instance' } },
    })
  })

  it('matches a specific question among other cards without sending an answer', async () => {
    const question = { ...request, toolName: 'AskUserQuestion', requestId: 'q', toolUseId: 'ask' }
    const current = syncedCard()
    useChatStore.setState({
      sessions: { [id]: {
        ...current, pendingPermissions: { ...current.pendingPermissions, q: question },
        messages: [
          { id: 'other', type: 'permission_request', timestamp: 11, ...request },
          { id: 'question', type: 'tool_use', permissionRequestId: 'q', timestamp: 12, ...question },
        ],
      } },
    })
    const { result } = renderHook(() => useOpenInboxTask())
    await act(async () => result.current(target, permissionDecision(question)))
    expect(useTrajectoryViewStore.getState().nav).toMatchObject({
      sessionId: id, target: { permission: { requestId: 'q', requestInstanceId: 'instance' } },
    })
    expect(useChatStore.getState().sessions[id]?.pendingPermissions).toEqual({ r: request, q: question })
  })

  it.each(['instance', 'archive', 'tab', 'timeout', 'host'] as const)('cancels a pending jump after %s changes', async reason => {
    vi.useFakeTimers()
    useTrajectoryViewStore.getState().setMode(id, 'trajectory')
    const { result } = renderHook(() => useOpenInboxTask())
    await act(async () => result.current(target, permission))
    act(() => {
      if (reason === 'instance') useChatStore.setState({ sessions: { [id]: syncedCard('new') } })
      if (reason === 'archive') useSessionStore.setState({ sessions: [{ ...session, archived: true }] })
      if (reason === 'tab') useTabStore.setState({ activeTabId: 'other' })
      if (reason === 'timeout') vi.advanceTimersByTime(15_000)
      if (reason === 'host') endConnection()
    })
    useChatStore.setState({ sessions: { [id]: syncedCard() } })
    expect(useTrajectoryViewStore.getState().nav).toBeNull()
    expect(useTrajectoryViewStore.getState().modes[id]).toBe('trajectory')
  })

  it('blocks a stale summary that returns after another host takes over', async () => {
    useSessionStore.setState({ sessions: [] })
    let finish!: (row: SessionListItem) => void
    vi.spyOn(sessionsApi, 'getSummary').mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const { result } = renderHook(() => useOpenInboxTask())
    const pending = result.current(target, permission)
    endConnection()
    finish(session)
    await pending
    expect(connect).not.toHaveBeenCalled()
    expect(useTabStore.getState().activeTabId).not.toBe(id)
  })

  it('opens review notes only for the selected session and clears a plan target on tab change', async () => {
    const notes = vi.spyOn(useWorkspaceChatContextStore.getState(), 'openPendingReview').mockReturnValue('review')
    const refresh = vi.spyOn(useTeamPlanStore.getState(), 'refresh').mockResolvedValue(undefined)
    const { result } = renderHook(() => useOpenInboxTask())
    await act(async () => result.current(target, 'review'))
    expect(notes).toHaveBeenCalledExactlyOnceWith(id)
    await act(async () => result.current(target, teamPlanDecision({ planId: 'p', incarnationId: 't', revision: 2 })))
    expect(refresh).toHaveBeenCalledWith(id)
    expect(useTeamPlanStore.getState().reviewTarget).toEqual({
      sessionId: id, planId: 'p', incarnationId: 't', expectedRevision: 2,
    })
    useTabStore.setState({ activeTabId: 'other' })
    expect(useTeamPlanStore.getState().reviewTarget).toBeUndefined()
  })
})
