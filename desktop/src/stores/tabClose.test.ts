import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

const sessionsApiMock = vi.hoisted(() => ({
  delete: vi.fn(() => Promise.resolve()),
  discardPlaceholder: vi.fn(() => Promise.resolve()),
  batchDelete: vi.fn(async (ids: string[]) => ({ successes: ids, failures: [] })),
  list: vi.fn(async () => ({ sessions: [] })),
  getSummary: vi.fn(),
  getHistoryPage: vi.fn(),
}))
vi.mock('../api/sessions', () => ({ sessionsApi: sessionsApiMock }))

import { ApiError } from '../api/client'
import { endConnection } from '../api/connectionLifetime'
import { wsManager } from '../api/websocket'
import { t } from '../i18n'
import * as phone from '../lib/phoneWorkspace'
import type { BackgroundAgentTask } from '../types/chat'
import { createDefaultSessionState, useChatStore, type PerSessionState } from './chatStore'
import { useSessionRuntimeStore } from './sessionRuntimeStore'
import { useSessionStore } from './sessionStore'
import { captureTabStopTargets, closeTabsWithPolicy, getRunningSessionIds, reopenClosedSessionTab } from './tabClose'
import { useTabStore } from './tabStore'
import { useTeamPlanStore, type TeamPlanEntry } from './teamPlanStore'
import { useUIStore } from './uiStore'
import { useWorkflowStore } from './workflowStore'

const initialSessionState = useSessionStore.getState()
const connectToSession = vi.fn()
const disconnectSession = vi.fn(useChatStore.getInitialState().disconnectSession)

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function summary(id: string, title = id) {
  return {
    id,
    title,
    createdAt: '2026-10-01T00:00:00.000Z',
    modifiedAt: '2026-10-02T00:00:00.000Z',
    messageCount: 4,
    projectPath: '-workspace-repo',
    workDir: '/workspace/repo',
    workDirExists: true,
  }
}

function openPlaceholder(id: string, patch: Partial<PerSessionState> = {}) {
  useSessionStore.setState({ sessions: [{ ...summary(id, 'New Session'), messageCount: 0 }] })
  useTabStore.getState().openTab(id, 'New Session')
  useChatStore.setState({
    sessions: { [id]: { ...createDefaultSessionState(), historyStatus: 'ready', ...patch } },
  })
}

beforeEach(() => {
  sessionsApiMock.delete.mockReset().mockResolvedValue(undefined)
  sessionsApiMock.discardPlaceholder.mockReset().mockResolvedValue(undefined)
  disconnectSession.mockClear()
  useUIStore.setState({ toasts: [] })
  sessionsApiMock.getSummary.mockReset()
  sessionsApiMock.getHistoryPage.mockReset()
  connectToSession.mockReset()
  useTabStore.setState({ tabs: [], activeTabId: null, closedSessionTabs: [] })
  useSessionStore.setState({ ...initialSessionState, sessions: [], historicalSessionIds: new Set() })
  useChatStore.setState({ sessions: {}, connectToSession, disconnectSession })
})

describe('Stop & Close', () => {
  describe('background attempt ownership', () => {
    const id = 'workflow-close'
    const task: BackgroundAgentTask = {
      taskId: 'A', taskType: 'local_workflow', workflowRunId: 'review', toolUseId: 'tool-A',
      status: 'running', startedAt: 100, updatedAt: 100,
    }

    function updateSession(change: Partial<PerSessionState>) {
      const session = useChatStore.getState().sessions[id]!
      useChatStore.setState({ sessions: { [id]: { ...session, ...change } } })
    }

    function confirmLater() {
      const tabs = useTabStore.getState().tabs
      const ids = getRunningSessionIds(tabs)
      expect(ids).toEqual([id])
      const targets = captureTabStopTargets(ids)
      return (stop = true) => closeTabsWithPolicy(tabs, ids, stop, targets)
    }

    function expectRetired() {
      expect(wsManager.send).not.toHaveBeenCalled()
      expect(disconnectSession).not.toHaveBeenCalled()
      expect(useTabStore.getState().activeTabId).toBe(id)
      expect(useUIStore.getState().addToast).toHaveBeenCalledExactlyOnceWith({
        type: 'error', message: t('chat.stopTargetChanged'),
      })
    }

    function workflowEvent(taskId: string, subtype: 'task_started' | 'task_notification') {
      useChatStore.getState().handleServerMessage(id, {
        type: 'system_notification', subtype,
        data: {
          task_id: taskId, task_type: 'local_workflow', workflow_run_id: 'review',
          tool_use_id: 'tool-' + taskId, workflow_name: 'Review',
          ...(subtype === 'task_notification' ? { status: 'completed' } : {}),
        },
      })
    }

    beforeEach(() => {
      openPlaceholder(id, { connectionState: 'connected' })
      vi.spyOn(wsManager, 'send').mockImplementation(() => {})
      vi.spyOn(useUIStore.getState(), 'addToast').mockImplementation(() => {})
    })

    afterEach(() => {
      const timer = useChatStore.getState().sessions[id]?.elapsedTimer
      if (timer) clearInterval(timer)
      useWorkflowStore.getState().clearSession(id)
      useTabStore.setState({ tabs: [], activeTabId: null })
      vi.restoreAllMocks()
    })

    it('requires a fresh confirmation to stop a resumed workflow in the same run', () => {
      workflowEvent('A', 'task_started')
      const confirm = confirmLater()
      workflowEvent('B', 'task_started')
      expect(Object.keys(useChatStore.getState().sessions[id]!.backgroundAgentTasks!)).toEqual(['B'])
      confirm()
      expectRetired()

      const confirmAgain = confirmLater()
      confirmAgain()
      expect(vi.mocked(wsManager.send).mock.calls).toEqual([
        [id, { type: 'stop_generation' }],
        [id, { type: 'stop_background_task', taskId: 'B' }],
      ])
      expect(disconnectSession).toHaveBeenCalledExactlyOnceWith(id)
    })

    it('never falls back to an untargeted stop after the only workflow finishes', () => {
      workflowEvent('A', 'task_started')
      const confirm = confirmLater()
      workflowEvent('A', 'task_notification')
      expect(getRunningSessionIds(useTabStore.getState().tabs)).toEqual([])
      confirm()
      expectRetired()
    })

    it('does not include a second workflow that joined while the original is still running', () => {
      workflowEvent('A', 'task_started')
      const confirm = confirmLater()
      useChatStore.getState().handleServerMessage(id, {
        type: 'system_notification', subtype: 'task_started',
        data: { task_id: 'B', task_type: 'local_workflow', workflow_run_id: 'other', tool_use_id: 'tool-B' },
      })
      expect(Object.keys(useChatStore.getState().sessions[id]!.backgroundAgentTasks!)).toEqual(['A', 'B'])
      confirm()
      expectRetired()
    })

    it.each([
      ['start time', { startedAt: 200 }],
      ['workflow run', { workflowRunId: 'other' }],
      ['tool use', { toolUseId: 'tool-new' }],
    ] as const)('rejects a reused task id when only the %s changes', (_, change) => {
      updateSession({ backgroundAgentTasks: { A: task } })
      const confirm = confirmLater()
      updateSession({ backgroundAgentTasks: { A: { ...task, ...change } } })
      confirm()
      expectRetired()
    })

    it('rejects a new background task even while the same foreground turn is active', () => {
      updateSession({ chatState: 'thinking', stopTurnId: 'turn' })
      const confirm = confirmLater()
      workflowEvent('A', 'task_started')
      confirm()
      expectRetired()
    })

    it('does not let a background confirmation stop a new foreground turn without a turn id', () => {
      workflowEvent('A', 'task_started')
      const confirm = confirmLater()
      useChatStore.getState().handleServerMessage(id, { type: 'status', state: 'thinking' })
      confirm()
      expectRetired()
    })

    it.each(['finished', 'replaced'])('retires Stop when a turn without an id has %s', change => {
      const { handleServerMessage } = useChatStore.getState()
      handleServerMessage(id, { type: 'status', state: 'thinking' })
      const confirm = confirmLater()
      handleServerMessage(id, { type: 'status', state: 'idle' })
      if (change === 'replaced') handleServerMessage(id, { type: 'status', state: 'thinking' })
      confirm()
      expectRetired()
    })

    it('keeps a newly started workflow connected if it arrives just after stop acceptance', async () => {
      updateSession({ chatState: 'thinking', stopTurnId: 'turn' })
      const confirm = confirmLater()
      confirm()
      useChatStore.getState().handleServerMessage(id, { type: 'stop_accepted' })
      workflowEvent('B', 'task_started')
      await Promise.resolve()
      expect(wsManager.send).toHaveBeenCalledExactlyOnceWith(id, {
        type: 'stop_generation', target: { sessionId: id, turnId: 'turn' },
      })
      expect(disconnectSession).not.toHaveBeenCalled()
      expect(useTabStore.getState().activeTabId).toBe(id)
    })

    it('honors the same attempt after progress and preserves the legacy stop order', () => {
      workflowEvent('A', 'task_started')
      const confirm = confirmLater()
      useChatStore.getState().handleServerMessage(id, {
        type: 'system_notification', subtype: 'task_progress',
        data: { task_id: 'A', workflow_run_id: 'review', description: 'Reading files', usage: { total_tokens: 42 } },
      })
      expect(useChatStore.getState().sessions[id]?.backgroundAgentTasks?.A?.usage?.totalTokens).toBe(42)
      confirm()
      expect(vi.mocked(wsManager.send).mock.calls).toEqual([
        [id, { type: 'stop_generation' }],
        [id, { type: 'stop_background_task', taskId: 'A' }],
      ])
      expect(disconnectSession).toHaveBeenCalledExactlyOnceWith(id)
    })

    it('stops only the surviving confirmed task when a sibling finishes', () => {
      workflowEvent('A', 'task_started')
      useChatStore.getState().handleServerMessage(id, {
        type: 'system_notification', subtype: 'task_started',
        data: { task_id: 'shell', task_type: 'local_bash' },
      })
      const confirm = confirmLater()
      workflowEvent('A', 'task_notification')
      confirm()
      expect(vi.mocked(wsManager.send).mock.calls).toEqual([
        [id, { type: 'stop_generation' }],
        [id, { type: 'stop_background_task', taskId: 'shell' }],
      ])
      expect(disconnectSession).toHaveBeenCalledExactlyOnceWith(id)
    })

    it('keeps immediate legacy stops for an active turn without a turn id', () => {
      updateSession({ chatState: 'thinking' })
      closeTabsWithPolicy(useTabStore.getState().tabs, [id], true)
      expect(wsManager.send).toHaveBeenCalledExactlyOnceWith(id, { type: 'stop_generation' })
      expect(disconnectSession).toHaveBeenCalledExactlyOnceWith(id)
    })

    it('still allows Keep Running when a workflow resumes during confirmation', () => {
      workflowEvent('A', 'task_started')
      const confirm = confirmLater()
      workflowEvent('B', 'task_started')
      confirm(false)
      expect(wsManager.send).not.toHaveBeenCalled()
      expect(disconnectSession).not.toHaveBeenCalled()
      expect(useTabStore.getState().tabs).toHaveLength(0)
      expect(useChatStore.getState().sessions[id]?.backgroundAgentTasks?.B?.status).toBe('running')
    })
  })

  describe('team and turn ownership', () => {
    const runtime = { providerId: 'fixture', modelId: 'model' }
    function showTeam(incarnationId = 'run', revision = 1, requestId = 'approve') {
      const entry: TeamPlanEntry = {
        plan: {
          schemaVersion: 1, planId: 'plan', sessionId: 'lead', teamName: 'team', incarnationId,
          revision: 3, state: 'running', workDir: '/fixture', createdAt: 1, updatedAt: 3,
          leaderRuntime: runtime, members: [], tasks: [],
          approvedSnapshot: { requestId, revision: 1, approvedAt: 2, leaderRuntime: runtime, members: [], tasks: [] },
        },
        control: { revision, state: 'running', members: [
          { id: 'a', name: 'Worker', sessionId: 'a1', state: 'running', runtime, selectable: false, requestIds: [] },
        ] },
        loading: false, busy: false, error: null, conflict: false,
      }
      useTeamPlanStore.setState({ bySession: { lead: entry } })
    }

    beforeEach(() => {
      openPlaceholder('lead', { connectionState: 'connected' })
      showTeam()
      vi.spyOn(wsManager, 'send').mockImplementation(() => {})
      vi.spyOn(useUIStore.getState(), 'addToast').mockImplementation(() => {})
    })

    afterEach(() => {
      vi.restoreAllMocks()
      useTeamPlanStore.setState({ bySession: {} })
    })

    it.each(['replacement', 'resume', 'completed pause'])('retires an old confirmation after a %s', change => {
      const targets = captureTabStopTargets(['lead'])
      if (change === 'replacement') showTeam('other')
      if (change === 'resume') showTeam('run', 3)
      if (change === 'completed pause') {
        const entry = useTeamPlanStore.getState().bySession.lead!
        useTeamPlanStore.setState({ bySession: { lead: {
          ...entry, control: { revision: 1, state: 'partial', members: [
            { ...entry.control!.members[0]!, state: 'paused', selectable: true },
          ] },
        } } })
      }
      closeTabsWithPolicy(useTabStore.getState().tabs, ['lead'], true, targets)
      expect(wsManager.send).not.toHaveBeenCalled()
      expect(useUIStore.getState().addToast).toHaveBeenCalledTimes(1)
      expect(disconnectSession).not.toHaveBeenCalled()
      expect(useTabStore.getState().activeTabId).toBe('lead')
    })

    it.each(['replacement', 'approval', 'resume', 'turn', 'preparing', 'permission', 'refresh'])('checks the accepted target before closing after %s', async change => {
      const targets = captureTabStopTargets(['lead'])
      closeTabsWithPolicy(useTabStore.getState().tabs, ['lead'], true, targets)
      expect(wsManager.send).toHaveBeenCalledExactlyOnceWith('lead', {
        type: 'stop_generation', target: { sessionId: 'lead', turnId: null, team: {
          planId: 'plan', incarnationId: 'run', approval: { requestId: 'approve', revision: 1 },
        } },
      })
      if (change === 'replacement') showTeam('other')
      if (change === 'approval') showTeam('run', 1, 'retry')
      if (change === 'resume') showTeam('run', 3)
      if (change === 'refresh') showTeam()
      useChatStore.getState().handleServerMessage('lead', { type: 'stop_accepted' })
      if (change === 'preparing') useChatStore.getState().setPreparingTurn('lead', true)
      if (change === 'permission') {
        useChatStore.getState().handleServerMessage('lead', {
          type: 'permission_request', requestId: 'fresh', toolName: 'Read', input: { path: 'fixture' },
        })
      }
      if (change === 'turn') {
        useChatStore.setState({ sessions: { lead: {
          ...createDefaultSessionState(), connectionState: 'connected', chatState: 'thinking', stopTurnId: 'next',
        } } })
      }
      await Promise.resolve()
      expect(wsManager.send).toHaveBeenCalledTimes(1)
      expect(disconnectSession).toHaveBeenCalledTimes(change === 'refresh' ? 1 : 0)
      expect(useTabStore.getState().tabs).toHaveLength(change === 'refresh' ? 0 : 1)
      if (change === 'turn') expect(useChatStore.getState().sessions.lead?.stopTurnId).toBe('next')
      if (change === 'permission') expect(useChatStore.getState().sessions.lead?.pendingPermission?.requestId).toBe('fresh')
    })

    it.each([true, false])('protects a sibling that started during confirmation (stop=%s)', async stop => {
      useTabStore.getState().openTab('other', 'Other')
      const tabs = useTabStore.getState().tabs
      const ids = getRunningSessionIds(tabs)
      const targets = captureTabStopTargets(ids)
      useChatStore.setState({ sessions: { ...useChatStore.getState().sessions, other: {
        ...createDefaultSessionState(), connectionState: 'connected', chatState: 'thinking', stopTurnId: 'new',
      } } })
      closeTabsWithPolicy(tabs, ids, stop, stop ? targets : undefined)
      if (!stop) {
        expect(wsManager.send).not.toHaveBeenCalled()
        expect(disconnectSession).not.toHaveBeenCalled()
        expect(useTabStore.getState().tabs).toHaveLength(0)
        return
      }
      useChatStore.getState().handleServerMessage('lead', { type: 'stop_accepted' })
      await Promise.resolve()
      expect(wsManager.send).toHaveBeenCalledTimes(1)
      expect(disconnectSession).toHaveBeenCalledExactlyOnceWith('lead')
      expect(useTabStore.getState().tabs.map(tab => tab.sessionId)).toEqual(['other'])
    })
  })

  it.each(['accepted', 'refused'] as const)('waits for a targeted Stop to be %s before closing the tab', async outcome => {
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    const toast = vi.spyOn(useUIStore.getState(), 'addToast').mockImplementation(() => {})
    try {
      useTabStore.getState().openTab('lead', 'Lead')
      useChatStore.setState({ sessions: { lead: {
        ...createDefaultSessionState(), connectionState: 'connected', chatState: 'thinking', stopTurnId: 'A',
        backgroundAgentTasks: {
          shell: { taskId: 'shell', taskType: 'local_bash', status: 'running', startedAt: 1, updatedAt: 1 },
        },
      } } })
      closeTabsWithPolicy(useTabStore.getState().tabs, ['lead'], true)
      expect(useChatStore.getState().disconnectSession).not.toHaveBeenCalled()
      expect(useTabStore.getState().tabs).toHaveLength(1)
      useChatStore.getState().handleServerMessage('lead', outcome === 'accepted'
        ? { type: 'stop_accepted' }
        : { type: 'error', code: 'STOP_TARGET_CHANGED', message: 'Changed' })
      await Promise.resolve()
      expect(useChatStore.getState().disconnectSession).toHaveBeenCalledTimes(outcome === 'accepted' ? 1 : 0)
      expect(useTabStore.getState().tabs).toHaveLength(outcome === 'accepted' ? 0 : 1)
      expect(send).toHaveBeenCalledTimes(1)
    } finally {
      toast.mockRestore()
      send.mockRestore()
    }
  })

  it('preserves a recovered rewind draft and the current composer after Stop & Close acceptance', async () => {
    const id = 'stop-after-rewind'
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    onTestFinished(() => { send.mockRestore() })
    openPlaceholder(id, { connectionState: 'connected', chatState: 'thinking', stopTurnId: 'later-turn' })
    const store = useChatStore.getState()
    const draft = { content: 'Original', displayContent: 'Original', paused: true, recoveredFromRewind: true } as const
    const rowId = store.queueUserMessage(id, draft)
    const { tabs } = useTabStore.getState()
    closeTabsWithPolicy(tabs, getRunningSessionIds(tabs), true)
    expect(disconnectSession).not.toHaveBeenCalled()
    const newer = { input: 'Later', attachments: [{ id: 'file', type: 'file' as const, name: 'later.pdf' }] }
    store.setComposerDraft(id, newer)
    store.handleServerMessage(id, { type: 'stop_accepted' })
    await Promise.resolve()

    expect(disconnectSession).toHaveBeenCalledExactlyOnceWith(id, { keepTranscript: true })
    expect(useTabStore.getState().tabs).toHaveLength(0)
    await expect(reopenClosedSessionTab()).resolves.toBe(true)
    expect(store.getSession(id).queuedUserMessages).toMatchObject([{ ...draft, id: rowId }])
    expect(store.getSession(id).composerDraft).toEqual(newer)
    expect(send).toHaveBeenCalledExactlyOnceWith(id, {
      type: 'stop_generation', target: expect.objectContaining({ sessionId: id, turnId: 'later-turn' }),
    })
  })

  it('does not close a new turn that starts before the previous Stop callback', async () => {
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    const id = 'new-turn'
    onTestFinished(() => {
      const timer = useChatStore.getState().sessions[id]?.elapsedTimer
      if (timer) clearInterval(timer)
      send.mockRestore()
    })
    openPlaceholder(id, { connectionState: 'connected', chatState: 'thinking', stopTurnId: 'A' })
    closeTabsWithPolicy(useTabStore.getState().tabs, [id], true)
    useChatStore.getState().handleServerMessage(id, { type: 'stop_accepted' })
    useChatStore.getState().handleServerMessage(id, { type: 'status', state: 'thinking', stopTurnId: 'B' })
    await Promise.resolve()
    expect(useTabStore.getState().activeTabId).toBe(id)
    expect(disconnectSession).not.toHaveBeenCalled()
  })

  it.each([false, true])('retires Stop & Close when Keep Running closes the original tab (reopened=%s)', async reopened => {
    const id = 'kept-during-stop-' + reopened
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    try {
      openPlaceholder(id, { connectionState: 'connected', chatState: 'thinking', stopTurnId: 'A' })
      closeTabsWithPolicy(useTabStore.getState().tabs, [id], true)
      closeTabsWithPolicy(useTabStore.getState().tabs, [id], false)
      expect(useTabStore.getState().tabs).toHaveLength(0)
      if (reopened) await expect(reopenClosedSessionTab()).resolves.toBe(true)

      useChatStore.getState().handleServerMessage(id, { type: 'stop_accepted' })
      await Promise.resolve()

      expect(useChatStore.getState().sessions[id]?.chatState).toBe('idle')
      expect(disconnectSession).not.toHaveBeenCalled()
      expect(useTabStore.getState().activeTabId).toBe(reopened ? id : null)
      if (!reopened) await expect(reopenClosedSessionTab()).resolves.toBe(true)
      expect(useTabStore.getState().closedSessionTabs).toEqual([])
      expect(sessionsApiMock.discardPlaceholder).not.toHaveBeenCalled()
      expect(send).toHaveBeenCalledTimes(1)
    } finally {
      send.mockRestore()
    }
  })

  it('ignores an accepted Stop when the connection changes before the close callback', async () => {
    const id = 'stop-host-change'
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    try {
      openPlaceholder(id, { connectionState: 'connected', chatState: 'thinking', stopTurnId: 'A' })
      closeTabsWithPolicy(useTabStore.getState().tabs, [id], true)
      useChatStore.getState().handleServerMessage(id, { type: 'stop_accepted' })
      endConnection()
      openPlaceholder(id, { connectionState: 'connected' })
      await Promise.resolve()

      expect(useTabStore.getState().activeTabId).toBe(id)
      expect(useTabStore.getState().closedSessionTabs).toEqual([])
      expect(disconnectSession).not.toHaveBeenCalled()
      expect(sessionsApiMock.discardPlaceholder).not.toHaveBeenCalled()
      expect(send).toHaveBeenCalledTimes(1)
    } finally {
      send.mockRestore()
    }
  })

  it('honors Stop & Close across title and status updates without discarding a just-stopped session', async () => {
    const id = 'stop-without-output'
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    try {
      openPlaceholder(id, { connectionState: 'connected', chatState: 'thinking', stopTurnId: 'A' })
      closeTabsWithPolicy(useTabStore.getState().tabs, [id], true)
      useTabStore.getState().updateTabTitle(id, 'Updated title')
      useTabStore.getState().updateTabStatus(id, 'running')
      useChatStore.getState().handleServerMessage(id, { type: 'stop_accepted' })
      await Promise.resolve()

      expect(disconnectSession).toHaveBeenCalledExactlyOnceWith(id)
      expect(useTabStore.getState().tabs).toHaveLength(0)
      expect(useTabStore.getState().closedSessionTabs).toEqual([{ sessionId: id, title: 'Updated title' }])
      await expect(reopenClosedSessionTab()).resolves.toBe(true)
      expect(sessionsApiMock.discardPlaceholder).not.toHaveBeenCalled()
      expect(sessionsApiMock.delete).not.toHaveBeenCalled()
      expect(send).toHaveBeenCalledTimes(1)
    } finally {
      send.mockRestore()
    }
  })

  it.each(['reconnecting', 'syncing', 'shell send failed'])('keeps the affected tab open when %s', (failure) => {
    const send = vi.spyOn(wsManager, 'send').mockImplementation((_id, message) => {
      if (message.type === 'stop_background_task') throw new Error('Socket closed')
    })
    const toast = vi.spyOn(useUIStore.getState(), 'addToast').mockImplementation(() => {})
    try {
      useTabStore.getState().openTab('lead', 'Lead')
      useTabStore.getState().openTab('idle', 'Idle')
      useChatStore.setState({ sessions: { lead: {
        ...createDefaultSessionState(),
        connectionState: failure === 'reconnecting' ? 'reconnecting' : 'connected',
        awaitingReconnectSync: failure === 'syncing',
        chatState: 'thinking',
        backgroundAgentTasks: {
          shell: { taskId: 'shell', taskType: 'local_bash', status: 'running', startedAt: 1, updatedAt: 1 },
        },
      } } })

      closeTabsWithPolicy(useTabStore.getState().tabs, ['lead'], true)

      expect(send.mock.calls.map(([, msg]) => msg.type)).toEqual(
        failure === 'shell send failed' ? ['stop_generation', 'stop_background_task'] : [],
      )
      expect(toast).toHaveBeenCalledTimes(1)
      expect(useChatStore.getState().disconnectSession).toHaveBeenCalledExactlyOnceWith('idle')
      expect(useTabStore.getState().tabs.map(tab => tab.sessionId)).toEqual(['lead'])
      expect(useTabStore.getState().closedSessionTabs.map(tab => tab.sessionId)).toEqual(['idle'])
    } finally {
      toast.mockRestore()
      send.mockRestore()
    }
  })
})

describe('reopening a closed chat tab', () => {
  it('opens the most recently closed chat and connects to it', async () => {
    useSessionStore.setState({ sessions: [summary('a'), summary('b', 'Session B')] as never })
    useTabStore.setState({ closedSessionTabs: [{ sessionId: 'a', title: 'A' }, { sessionId: 'b', title: 'B' }] })

    await expect(reopenClosedSessionTab()).resolves.toBe(true)

    expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toEqual(['b'])
    expect(useTabStore.getState().tabs[0]?.title).toBe('Session B')
    expect(useTabStore.getState().activeTabId).toBe('b')
    expect(connectToSession).toHaveBeenCalledWith('b')
    expect(useTabStore.getState().closedSessionTabs).toEqual([{ sessionId: 'a', title: 'A' }])
  })

  it('looks up a chat that is not in the loaded list, and skips one deleted since', async () => {
    useTabStore.setState({ closedSessionTabs: [{ sessionId: 'old', title: 'Old' }, { sessionId: 'deleted', title: 'Gone' }] })
    sessionsApiMock.getSummary.mockImplementation(async (id: string) => {
      if (id === 'deleted') throw new ApiError(404, 'Session not found')
      return summary(id, 'Old session')
    })

    await expect(reopenClosedSessionTab()).resolves.toBe(true)

    expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toEqual(['old'])
    expect(useTabStore.getState().closedSessionTabs).toEqual([])
  })

  it('reopens a phone first turn with an empty history and no disk summary', async () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    const host = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    onTestFinished(() => { host.mockRestore() })
    const id = 'reopen-first'
    workspace.saveSessionDraft(id, { input: 'first', attachments: [], retryFirstSend: true })
    useTabStore.getState().rememberClosedSessionTab({ sessionId: id, title: 'Saved' })
    sessionsApiMock.getSummary.mockRejectedValue(new ApiError(404, 'No disk summary'))
    sessionsApiMock.getHistoryPage.mockResolvedValue({ messages: [] })
    await expect(reopenClosedSessionTab()).resolves.toBe(true)
    expect(useTabStore.getState().tabs).toMatchObject([{ sessionId: id, title: 'Saved' }])
    expect(connectToSession).toHaveBeenCalledExactlyOnceWith(id)
    expect(workspace.getSessionDraft(id)?.input).toBe('first')
  })

  it('does not undo a manual open and close while a reopen request is pending', async () => {
    const id = 'manual-close'
    const read = deferred<ReturnType<typeof summary>>()
    sessionsApiMock.getSummary.mockReturnValueOnce(read.promise)
    const tabs = useTabStore.getState()
    tabs.rememberClosedSessionTab({ sessionId: id, title: 'Saved' })
    const opening = reopenClosedSessionTab()
    tabs.openTab(id, 'Manual')
    tabs.closeTab(id)
    read.resolve(summary(id))
    await expect(opening).resolves.toBe(false)
    expect(connectToSession).not.toHaveBeenCalled()
    expect(useTabStore.getState().closedSessionTabs).toEqual([{ sessionId: id, title: 'Manual' }])
    expect(useTabStore.getState().tabs).toEqual([])
  })

  it.each(['status', 'navigate', 'delete'])('respects a concurrent %s during reopen', async change => {
    const closed = { sessionId: 'reopen-' + change, title: 'Saved' }
    const read = deferred<ReturnType<typeof summary>>()
    sessionsApiMock.getSummary.mockReturnValueOnce(read.promise)
    const tabs = useTabStore.getState()
    tabs.openTab('other', 'Other')
    tabs.rememberClosedSessionTab(closed)
    const opening = reopenClosedSessionTab()
    if (change === 'status') tabs.updateTabStatus('other', 'running')
    if (change === 'navigate') tabs.setActiveTab(null)
    if (change === 'delete') await useSessionStore.getState().deleteSession(closed.sessionId)
    read.resolve(summary(closed.sessionId))
    await expect(opening).resolves.toBe(change === 'status')
    expect(useTabStore.getState().closedSessionTabs).toEqual(change === 'navigate' ? [closed] : [])
    expect(connectToSession).toHaveBeenCalledTimes(change === 'status' ? 1 : 0)
    if (change === 'navigate') expect(useTabStore.getState().activeTabId).toBeNull()
  })

  it('skips a missing phone session without deleting its draft or blocking older tabs', async () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    const host = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    onTestFinished(() => { host.mockRestore() })
    workspace.saveSessionDraft('missing', { input: 'first', attachments: [], pendingFirstSend: true })
    useSessionStore.setState({ sessions: [summary('older')] })
    useTabStore.setState({ closedSessionTabs: [{ sessionId: 'older', title: 'Older' }, { sessionId: 'missing', title: 'Gone' }] })
    sessionsApiMock.getSummary.mockRejectedValueOnce(new ApiError(404, 'No disk summary'))
    sessionsApiMock.getHistoryPage.mockRejectedValueOnce(new ApiError(404, 'No session'))
    await expect(reopenClosedSessionTab()).resolves.toBe(true)
    expect(connectToSession).toHaveBeenCalledExactlyOnceWith('older')
    expect(workspace.recoverableSessionIds()).toEqual(['missing'])
    expect(sessionsApiMock.getHistoryPage).toHaveBeenCalledOnce()
  })

  it('keeps the closed entry when a manual reopen returns a different session id', async () => {
    const tab = { sessionId: 'requested', title: 'Saved' }
    useTabStore.getState().rememberClosedSessionTab(tab)
    sessionsApiMock.getSummary.mockResolvedValueOnce(summary('wrong'))
    await expect(reopenClosedSessionTab()).resolves.toBe(false)
    expect(connectToSession).not.toHaveBeenCalled()
    expect(useTabStore.getState()).toMatchObject({ tabs: [], closedSessionTabs: [tab] })
    expect(useSessionStore.getState().sessions).toEqual([])
  })

  it.each(['tab', 'home'])('rejects an old reopen when the user navigates away and back to the same %s', async origin => {
    const read = deferred<ReturnType<typeof summary>>()
    sessionsApiMock.getSummary.mockReturnValueOnce(read.promise)
    const tabs = useTabStore.getState()
    tabs.openTab('other', 'Other')
    tabs.openTab('current', 'Current')
    const selected = origin === 'home' ? null : 'current'
    if (origin === 'home') tabs.setActiveTab(null)
    const closed = { sessionId: 'reopen-after-navigation', title: 'Saved' }
    tabs.rememberClosedSessionTab(closed)
    const opening = reopenClosedSessionTab()
    tabs.setActiveTab('other')
    tabs.setActiveTab(selected)
    read.resolve(summary(closed.sessionId))
    await expect(opening).resolves.toBe(false)
    expect(connectToSession).not.toHaveBeenCalled()
    expect(useTabStore.getState()).toMatchObject({ activeTabId: selected, closedSessionTabs: [closed] })
  })

  it('keeps the explicit reopen target when the phone queue is cleared during its history probe', async () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    const host = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    onTestFinished(() => { host.mockRestore() })
    const id = 'reopen-queue'
    const closed = { sessionId: id, title: 'Saved' }
    workspace.saveQueue(id, [{ id: 'second', content: 'next', displayContent: 'next', createdAt: 1 }])
    useTabStore.setState({ closedSessionTabs: [{ sessionId: 'older', title: 'Older' }, closed] })
    useSessionStore.setState({ sessions: [summary('older')] })
    sessionsApiMock.getSummary.mockRejectedValueOnce(new ApiError(404, 'No disk summary'))
    sessionsApiMock.getHistoryPage.mockImplementationOnce(async () => {
      workspace.saveQueue(id, [])
      return { messages: [] }
    })
    await expect(reopenClosedSessionTab()).resolves.toBe(false)
    expect(sessionsApiMock.getHistoryPage).toHaveBeenCalledOnce()
    expect(connectToSession).not.toHaveBeenCalled()
    expect(useTabStore.getState().closedSessionTabs).toEqual([{ sessionId: 'older', title: 'Older' }, closed])
    expect(useTabStore.getState().tabs).toEqual([])
  })

  it('skips a chat whose tab is already open again', async () => {
    useSessionStore.setState({ sessions: [summary('a'), summary('b')] as never })
    useTabStore.getState().openTab('b', 'B')
    useTabStore.setState({ closedSessionTabs: [{ sessionId: 'a', title: 'A' }, { sessionId: 'b', title: 'B' }] })

    await reopenClosedSessionTab()

    expect(useTabStore.getState().tabs.map((tab) => tab.sessionId)).toEqual(['b', 'a'])
  })

  it('keeps the entry when the server cannot be reached', async () => {
    useTabStore.setState({ closedSessionTabs: [{ sessionId: 'a', title: 'A' }] })
    sessionsApiMock.getSummary.mockRejectedValue(new Error('offline'))

    await expect(reopenClosedSessionTab()).resolves.toBe(false)

    expect(useTabStore.getState().tabs).toEqual([])
    expect(useTabStore.getState().closedSessionTabs).toEqual([{ sessionId: 'a', title: 'A' }])
  })

  it.each(['success', 'missing', 'offline'])('ignores a late summary %s after switching connections', async outcome => {
    const read = deferred<ReturnType<typeof summary>>()
    sessionsApiMock.getSummary.mockReturnValueOnce(read.promise)
    useTabStore.getState().rememberClosedSessionTab({ sessionId: 'previous', title: 'Previous' })
    const reopening = reopenClosedSessionTab()
    expect(sessionsApiMock.getSummary).toHaveBeenCalledOnce()
    const { signal } = sessionsApiMock.getSummary.mock.calls[0]![1]

    endConnection()
    expect(signal.aborted).toBe(true)
    const current = { sessionId: 'current', title: 'Current' }
    useTabStore.getState().rememberClosedSessionTab(current)
    useSessionStore.setState({ sessions: [summary(current.sessionId)] })
    if (outcome === 'success') read.resolve(summary('previous'))
    else read.reject(outcome === 'missing' ? new ApiError(404, 'Missing') : new Error('Offline'))

    await expect(reopening).resolves.toBe(false)
    expect(useTabStore.getState().closedSessionTabs).toEqual([current])
    expect(useTabStore.getState().tabs).toEqual([])
    expect(useSessionStore.getState().sessions.map(row => row.id)).toEqual(['current'])
    expect(connectToSession).not.toHaveBeenCalled()
    expect(sessionsApiMock.getSummary).toHaveBeenCalledOnce()
  })

  it('does nothing when no chat tab was closed', async () => {
    await expect(reopenClosedSessionTab()).resolves.toBe(false)
    expect(connectToSession).not.toHaveBeenCalled()
  })
})

describe('deleted sessions are not offered back', () => {
  const closedIds = () => useTabStore.getState().closedSessionTabs.map((tab) => tab.sessionId)

  it.each([
    new Error('offline'),
    new ApiError(405, 'Old server'),
    new ApiError(409, 'Claimed by another client'),
  ])('keeps a failed placeholder cleanup reopenable and reports %s', async (error) => {
    const id = 'failed-placeholder'
    openPlaceholder(id)
    sessionsApiMock.discardPlaceholder.mockRejectedValueOnce(error)

    closeTabsWithPolicy(useTabStore.getState().tabs, [], false)

    await vi.waitFor(() => expect(useUIStore.getState().toasts).toHaveLength(1))
    expect(sessionsApiMock.discardPlaceholder.mock.calls).toEqual([[id]])
    expect(sessionsApiMock.delete).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions.map(session => session.id)).toEqual([id])
    expect(closedIds()).toEqual([id])
    await expect(reopenClosedSessionTab()).resolves.toBe(true)
    expect(useTabStore.getState().activeTabId).toBe(id)
  })

  it.each([true, false])('waits for pending placeholder deletion before reopening (success=%s)', async (success) => {
    const id = `pending-placeholder-${success}`
    openPlaceholder(id)
    let finish!: () => void
    sessionsApiMock.discardPlaceholder.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
      finish = () => success ? resolve() : reject(new Error('offline'))
    }))
    closeTabsWithPolicy(useTabStore.getState().tabs, [], false)
    const reopening = reopenClosedSessionTab()
    await vi.waitFor(() => expect(sessionsApiMock.discardPlaceholder).toHaveBeenCalledWith(id))
    expect(connectToSession).not.toHaveBeenCalled()
    finish()
    await expect(reopening).resolves.toBe(!success)
    expect(useTabStore.getState().activeTabId).toBe(success ? null : id)
  })

  it('reopens on the same connection if socket closure was not confirmed, without retrying deletion', async () => {
    const id = 'unconfirmed-close'
    const remove = vi.fn().mockRejectedValue(new DOMException('Disconnect unconfirmed', 'AbortError'))
    useSessionStore.setState({ deleteSession: remove })
    openPlaceholder(id)
    closeTabsWithPolicy(useTabStore.getState().tabs, [], false)

    await expect(reopenClosedSessionTab()).resolves.toBe(true)
    expect(remove.mock.calls).toEqual([[id, 'placeholder']])
    expect(connectToSession.mock.calls).toEqual([[id]])
    expect(useUIStore.getState().toasts).toEqual([])
  })

  it.each(['success', 'failure', 'abort'])('isolates a late cleanup %s from a second close of the same id', async outcome => {
    const old = deferred<void>()
    const current = deferred<void>()
    const remove = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
    useSessionStore.setState({ deleteSession: remove })
    const id = 'same-id'
    openPlaceholder(id)
    closeTabsWithPolicy(useTabStore.getState().tabs, [], false)
    const reopening = reopenClosedSessionTab()
    await Promise.resolve()
    expect(remove).toHaveBeenCalledWith(id, 'placeholder')

    endConnection()
    openPlaceholder(id)
    closeTabsWithPolicy(useTabStore.getState().tabs, [], false)
    await Promise.resolve()
    expect(remove).toHaveBeenCalledTimes(2)

    if (outcome === 'success') old.resolve()
    else old.reject(outcome === 'abort' ? new DOMException('Expired', 'AbortError') : new Error('Offline'))
    await expect(reopening).resolves.toBe(false)
    expect(useUIStore.getState().toasts).toEqual([])
    expect(closedIds()).toEqual([id])

    // Settling the old cleanup must not remove the new wait for this id.
    const retry = reopenClosedSessionTab()
    expect(connectToSession).not.toHaveBeenCalled()
    current.reject(new ApiError(409, 'In use'))
    await expect(retry).resolves.toBe(true)
    expect(connectToSession.mock.calls).toEqual([[id]])
    expect(useUIStore.getState().toasts).toHaveLength(1)
    expect(remove.mock.calls).toEqual([[id, 'placeholder'], [id, 'placeholder']])
  })

  it('drops a closed tab once its session is deleted from the sidebar', async () => {
    useSessionStore.setState({ sessions: [summary('del-closed-first'), summary('del-kept')] as never })
    useTabStore.getState().openTab('del-closed-first', 'A')
    useTabStore.getState().openTab('del-kept', 'B')
    useTabStore.getState().closeTab('del-closed-first')
    useTabStore.getState().closeTab('del-kept')

    await useSessionStore.getState().deleteSession('del-closed-first')

    expect(sessionsApiMock.delete).toHaveBeenCalledWith('del-closed-first')
    expect(sessionsApiMock.discardPlaceholder).not.toHaveBeenCalled()
    expect(closedIds()).toEqual(['del-kept'])
  })

  it('does not remember a tab the delete flow closes after deleting its session', async () => {
    // The sidebar, batch delete and the phone list all delete first, then close the tab.
    useSessionStore.setState({ sessions: [summary('del-open-1'), summary('del-open-2'), summary('del-open-3')] as never })
    for (const id of ['del-open-1', 'del-open-2', 'del-open-3']) useTabStore.getState().openTab(id, id)

    await useSessionStore.getState().deleteSession('del-open-1')
    useTabStore.getState().closeTab('del-open-1')
    const result = await useSessionStore.getState().deleteSessions(['del-open-2', 'del-open-3'])
    for (const id of result.successes) useTabStore.getState().closeTab(id)

    expect(closedIds()).toEqual([])
    expect(useTabStore.getState().tabs).toEqual([])
  })

  it('disconnects before discarding an unused placeholder and skips it on reopen', async () => {
    const id = 'del-placeholder'
    openPlaceholder(id, {
      repositoryLaunchDraft: { workDir: '/repo', branch: 'main', branchAutomatic: true, useWorktree: false },
    })

    closeTabsWithPolicy(useTabStore.getState().tabs, [], false)

    await vi.waitFor(() => expect(closedIds()).toEqual([]))
    expect(disconnectSession).toHaveBeenCalledBefore(sessionsApiMock.discardPlaceholder)
    expect(sessionsApiMock.discardPlaceholder.mock.calls).toEqual([[id]])
    expect(sessionsApiMock.delete).not.toHaveBeenCalled()
    await expect(reopenClosedSessionTab()).resolves.toBe(false)
  })

  it.each(['before', 'during'])('keeps a phone-only draft saved %s close until explicit deletion', async timing => {
    const id = 'phone-' + timing
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    const host = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    onTestFinished(() => { host.mockRestore() })
    openPlaceholder(id)
    const draft = { input: 'first', attachments: [], pendingFirstSend: true as const }
    if (timing === 'before') workspace.saveSessionDraft(id, draft)
    closeTabsWithPolicy(useTabStore.getState().tabs, [], false)
    if (timing === 'during') workspace.saveSessionDraft(id, draft)
    expect(useTabStore.getState().tabs).toEqual([])
    await expect(reopenClosedSessionTab()).resolves.toBe(true)
    expect(sessionsApiMock.discardPlaceholder).not.toHaveBeenCalled()
    expect(workspace.getPendingFirstDraft(id)?.input).toBe('first')
    await useSessionStore.getState().deleteSession(id)
    expect(workspace.getPendingFirstDraft(id)).toBeUndefined()
  })

  it.each(['before', 'during'] as const)('keeps a deferred model picked %s tab close until explicit deletion', async timing => {
    const id = 'desktop-choice-' + timing
    const choice = { providerId: 'local-provider', modelId: 'chosen-model' }
    const runtime = useSessionRuntimeStore.getState()
    openPlaceholder(id, { deferRuntimeConfig: true, connectionState: 'connected' })
    if (timing === 'before') runtime.setSelection(id, choice)

    closeTabsWithPolicy(useTabStore.getState().tabs, [], false)
    if (timing === 'during') {
      runtime.setSelection(id, choice)
    } else {
      // A pending project switch checks this entry before claiming its replacement id.
      expect(useChatStore.getState().sessions[id]?.connectionState).toBe('disconnected')
    }

    await expect(reopenClosedSessionTab()).resolves.toBe(true)
    expect(useTabStore.getState().activeTabId).toBe(id)
    expect(useSessionRuntimeStore.getState().selections[id]).toEqual(choice)
    expect(sessionsApiMock.discardPlaceholder).not.toHaveBeenCalled()
    expect(sessionsApiMock.delete).not.toHaveBeenCalled()

    await useSessionStore.getState().deleteSession(id)
    expect(sessionsApiMock.delete).toHaveBeenCalledWith(id)
    expect(useSessionRuntimeStore.getState().selections[id]).toBeUndefined()
  })

  it.each(['confirmed', 'immediate'])('still discards an unused placeholder with a %s runtime', async kind => {
    const id = kind + '-choice'
    openPlaceholder(id, { deferRuntimeConfig: kind === 'confirmed' })
    const runtime = useSessionRuntimeStore.getState()
    runtime.setSelection(id, { providerId: 'local-provider', modelId: 'chosen-model' })
    if (kind === 'confirmed') runtime.settleSelection(id)

    closeTabsWithPolicy(useTabStore.getState().tabs, [], false)

    await expect(reopenClosedSessionTab()).resolves.toBe(false)
    expect(sessionsApiMock.discardPlaceholder.mock.calls).toEqual([[id]])
    expect(sessionsApiMock.delete).not.toHaveBeenCalled()
  })

  it.each<[string, Partial<PerSessionState>]>([
    ['draft', { composerDraft: { input: 'unfinished', attachments: [] } }],
    ['team only', { composerDraft: { input: '', attachments: [], agentTeam: true } }],
    ['attachment', { composerDraft: { input: '', attachments: [{ id: 'a', name: 'a.txt', type: 'file' }] } }],
    ['queue', { queuedUserMessages: [{ id: 'q', content: 'next', displayContent: 'next', createdAt: 1 }] }],
    ['branch', { repositoryLaunchDraft: { workDir: '/repo', branch: 'feature', useWorktree: false } }],
  ])('retains the %s when reopening a closed tab', async (name, patch) => {
    const id = 'saved-' + name
    openPlaceholder(id, patch)
    closeTabsWithPolicy(useTabStore.getState().tabs, [], false)

    await expect(reopenClosedSessionTab()).resolves.toBe(true)
    expect(useChatStore.getState().sessions[id]).toMatchObject(patch)
    expect(sessionsApiMock.discardPlaceholder).not.toHaveBeenCalled()
    expect(sessionsApiMock.delete).not.toHaveBeenCalled()
  })

  it.each(['isSwitchingProject', 'isPreparingTurn'] as const)('cancels %s while retaining the draft on close', async flag => {
    const id = 'closing-' + flag
    openPlaceholder(id, { [flag]: true, composerDraft: { input: 'keep', attachments: [] } })
    closeTabsWithPolicy(useTabStore.getState().tabs, [], false)
    await expect(reopenClosedSessionTab()).resolves.toBe(true)
    expect(useChatStore.getState().sessions[id]?.[flag]).toBe(false)
    expect(useChatStore.getState().sessions[id]?.composerDraft?.input).toBe('keep')
    expect(sessionsApiMock.discardPlaceholder).not.toHaveBeenCalled()
    expect(sessionsApiMock.delete).not.toHaveBeenCalled()
  })

  it.each<[string, Partial<PerSessionState>]>([
    ['incomplete history', { historyStatus: 'error' }],
    ['windowed history', { historyWindowed: true }],
    ['switching project', { isSwitchingProject: true }],
    ['runtime startup', { antigravity: { state: 'pending' } }],
    ['native session', { nativeAgent: { state: 'active' } }],
  ])('skips cleanup for %s despite an empty list entry', async (name, patch) => {
    const id = 'protected-' + name
    openPlaceholder(id, patch)
    closeTabsWithPolicy(useTabStore.getState().tabs, [], false)

    await expect(reopenClosedSessionTab()).resolves.toBe(true)
    expect(sessionsApiMock.discardPlaceholder).not.toHaveBeenCalled()
    expect(sessionsApiMock.delete).not.toHaveBeenCalled()
  })

  it('preserves a placeholder that another open tab depends on', async () => {
    const id = 'parent'
    openPlaceholder(id)
    const parent = useTabStore.getState().tabs[0]!
    useTabStore.getState().openSubagentTab(id, 'tool', 'Subagent')
    closeTabsWithPolicy([parent], [], false)

    await expect(reopenClosedSessionTab()).resolves.toBe(true)
    expect(sessionsApiMock.discardPlaceholder).not.toHaveBeenCalled()
    expect(sessionsApiMock.delete).not.toHaveBeenCalled()
  })

  it('does not dispatch a queued cleanup to a different connection', async () => {
    openPlaceholder('previous-host')
    closeTabsWithPolicy(useTabStore.getState().tabs, [], false)
    endConnection()
    await Promise.resolve()
    expect(sessionsApiMock.discardPlaceholder).not.toHaveBeenCalled()
    expect(sessionsApiMock.delete).not.toHaveBeenCalled()
    await expect(reopenClosedSessionTab()).resolves.toBe(false)
    expect(connectToSession).not.toHaveBeenCalled()
    expect(sessionsApiMock.getSummary).not.toHaveBeenCalled()
  })

  it('keeps the draft saved by the mounted composer as the tab closes', async () => {
    const id = 'last-edit'
    openPlaceholder(id)
    closeTabsWithPolicy(useTabStore.getState().tabs, [], false)
    useChatStore.getState().setComposerDraft(id, { input: 'last edit', attachments: [] })

    await expect(reopenClosedSessionTab()).resolves.toBe(true)
    expect(useChatStore.getState().sessions[id]?.composerDraft?.input).toBe('last edit')
    expect(sessionsApiMock.discardPlaceholder).not.toHaveBeenCalled()
    expect(sessionsApiMock.delete).not.toHaveBeenCalled()
  })
})
