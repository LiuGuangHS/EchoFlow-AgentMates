import { ApiError } from '../api/client'
import { endConnection } from '../api/connectionLifetime'
import { teamsApi } from '../api/teams'
import * as phone from '../lib/phoneWorkspace'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  memberSessionId,
  memberQuestionForTab,
  memberReplySettlement,
  mergeMemberTranscriptDelta,
  mergeMemberTranscriptMessages,
  useTeamStore,
} from './teamStore'
import { registerAgentRunSession, useChatStore } from './chatStore'
import { useTabStore } from './tabStore'
import type { TeamMemberStatus, UIMessage } from '../types/chat'
import type { TeamMember, TeamWorkbenchSnapshot } from '../types/team'

const {
  getMemberTranscriptMock,
  getWorkbenchForSessionMock,
  getWorkbenchMock,
  getTeamMock,
  sendMemberMessageMock,
  updateMemberRuntimeMock,
} = vi.hoisted(() => ({
  getMemberTranscriptMock: vi.fn(),
  getWorkbenchForSessionMock: vi.fn(),
  getWorkbenchMock: vi.fn(),
  getTeamMock: vi.fn(),
  sendMemberMessageMock: vi.fn(),
  updateMemberRuntimeMock: vi.fn(),
}))

vi.mock('../api/teams', () => ({
  teamsApi: {
    getMemberTranscript: getMemberTranscriptMock,
    getWorkbenchForSession: getWorkbenchForSessionMock,
    getWorkbench: getWorkbenchMock,
    list: vi.fn(),
    get: getTeamMock,
    sendMemberMessage: sendMemberMessageMock,
    updateMemberRuntime: updateMemberRuntimeMock,
    delete: vi.fn(),
  },
}))

function userMessage(id: string, content: string, timestamp: number, pending = false): UIMessage {
  return {
    id,
    type: 'user_text',
    content,
    timestamp,
    ...(pending ? { pending: true } : {}),
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve
    reject = promiseReject
  })
  return { promise, reject, resolve }
}

function workbench(version: string, taskStatus: 'pending' | 'in_progress' | 'completed'): TeamWorkbenchSnapshot {
  return {
    version,
    generatedAt: `2026-08-08T00:00:0${version.slice(-1)}.000Z`,
    team: {
      name: 'team-workbench',
      leadAgentId: 'lead@team-workbench',
      leadSessionId: 'lead-session',
      members: [
        { agentId: 'lead@team-workbench', name: 'lead', role: 'lead', status: 'running' },
        { agentId: 'worker@team-workbench', name: 'worker', role: 'worker', status: 'running' },
      ],
    },
    tasks: [{
      id: '1',
      subject: 'Build workbench',
      description: 'Exercise the state reducer',
      status: taskStatus,
      owner: 'worker',
      blocks: [],
      blockedBy: [],
      taskListId: 'team-workbench',
    }],
    messages: [],
  }
}

describe('teamStore incremental transcript polling', () => {
  beforeEach(() => {
    getMemberTranscriptMock.mockReset()
    getWorkbenchForSessionMock.mockReset()
    getWorkbenchMock.mockReset()
    getTeamMock.mockReset()
    sendMemberMessageMock.mockReset()
    sendMemberMessageMock.mockResolvedValue({ ok: true })
    updateMemberRuntimeMock.mockReset()
    useTeamStore.getState().clearTeam()
    useChatStore.setState({ sessions: {} })
  })

  afterEach(() => {
    useTeamStore.getState().stopMemberPolling()
    useTeamStore.getState().clearTeam()
    useTabStore.getState().closeTab('team-member:idle-worker@team-idle')
    vi.useRealTimers()
  })

  it('appends unseen messages once and removes a matching pending echo', () => {
    const pending = userMessage('pending-1', 'please review', 1_000, true)
    const existing = [userMessage('durable-1', 'old', 500), pending]
    const delta = [
      userMessage('server-1', 'please review', 1_100),
      userMessage('server-1', 'please review', 1_100),
    ]

    const merged = mergeMemberTranscriptDelta(existing, delta)

    expect(merged.map(message => message.id)).toEqual(['durable-1', 'server-1'])
  })

  it('paginates older member history without moving the append cursor or replacing newer task evidence', async () => {
    const sessionId = 'team-member:worker@team-workbench'
    getWorkbenchMock.mockResolvedValue(workbench('v1', 'in_progress'))
    const timestamp = new Date().toISOString()
    const row = (id: string) => ({ id, type: 'user', content: id, timestamp })
    const page = { nextCursor: 'older-1', hasMore: true, historyComplete: false, sourceVersion: 'v1', scannedBytes: 20, omittedOversizedEntries: 0 }
    getMemberTranscriptMock.mockResolvedValueOnce({
      messages: [row('second')], signature: 'paged:1', cursor: 'tail-1', afterOrdinal: -1, page,
    }).mockResolvedValueOnce({
      messages: [row('third')], signature: 'paged:2', cursor: 'tail-2', afterOrdinal: -1,
      page: { ...page, nextCursor: 'ignore-tail-next', tailComplete: true },
    }).mockResolvedValueOnce({
      messages: [row('first'), row('second')], signature: 'paged:1', cursor: '', afterOrdinal: -1,
      page: { ...page, nextCursor: null, hasMore: false, omittedOversizedEntries: 1 },
    }).mockResolvedValueOnce({
      messages: [row('fourth')], signature: 'paged:3', cursor: 'tail-3', afterOrdinal: -1,
      page: { ...page, nextCursor: 'irrelevant', tailComplete: true },
    })
    await useTeamStore.getState().fetchWorkbench('team-workbench')
    const store = useTeamStore.getState()
    await store.refreshMemberSession(sessionId)
    await store.refreshMemberSession(sessionId)
    expect(useChatStore.getState().sessions[sessionId]?.historyPage?.nextCursor).toBe('older-1')
    await store.loadOlderMemberHistory(sessionId)
    expect(getMemberTranscriptMock.mock.calls[2]?.[2]).toMatchObject({ olderCursor: 'older-1' })
    await store.refreshMemberSession(sessionId)
    expect(getMemberTranscriptMock.mock.calls[3]?.[2]).toMatchObject({ cursor: 'tail-2', signature: 'paged:2' })
    const state = useChatStore.getState().sessions[sessionId]!
    expect(state.messages.map(message => message.id)).toEqual(['first', 'second', 'third', 'fourth'])
    expect(state.historyPage).toMatchObject({ nextCursor: null, omittedOversizedEntries: 1, historyComplete: false })
  })

  it('drains a split append when the final member poll has no later tick', async () => {
    const sessionId = 'team-member:worker@team-workbench'
    getWorkbenchMock.mockResolvedValue(workbench('v1', 'completed'))
    const page = { nextCursor: null, hasMore: false, historyComplete: false, sourceVersion: 'v1', scannedBytes: 20, omittedOversizedEntries: 0 }
    for (const id of ['first', 'second', 'third']) {
      getMemberTranscriptMock.mockResolvedValueOnce({
        messages: [{ id, type: 'user', content: id, timestamp: new Date().toISOString() }],
        signature: 'paged:1', cursor: 'tail-' + id, afterOrdinal: -1, page: { ...page, tailComplete: id !== 'second' },
      })
    }
    await useTeamStore.getState().fetchWorkbench('team-workbench')
    await useTeamStore.getState().refreshMemberSession(sessionId)
    await useTeamStore.getState().refreshMemberSession(sessionId)
    expect(getMemberTranscriptMock.mock.calls[2]?.[2]).toMatchObject({ cursor: 'tail-second' })
    expect(useChatStore.getState().sessions[sessionId]?.messages.map(row => row.id)).toEqual(['first', 'second', 'third'])
  })

  it('updates liveness at an unchanged version and stops a deleted canvas even after a stale event', async () => {
    const snapshot = workbench('v1', 'in_progress')
    getWorkbenchMock.mockResolvedValueOnce(snapshot).mockResolvedValueOnce({
      ...snapshot, team: { ...snapshot.team, members: snapshot.team.members.map(member => ({ ...member, activity: 'stopped' })) },
    })
    await useTeamStore.getState().fetchWorkbench('team-workbench')
    await useTeamStore.getState().fetchWorkbench('team-workbench')
    const frames = () => useTeamStore.getState().workbenchesBySession['lead-session']!.snapshots
    expect(frames()).toHaveLength(1)
    expect(frames()[0]?.team.members[1]?.activity).toBe('stopped')
    useTeamStore.getState().handleTeamDeleted('team-workbench', 'lead-session')
    useTeamStore.getState().handleTeamUpdate('team-workbench', [{ agentId: 'worker@team-workbench', role: 'worker', status: 'running', activity: 'active' }])
    expect(frames().at(-1)?.team.members[1]).toMatchObject({ status: 'completed', activity: 'exited' })
  })

  it('drains a native stop once, rejects stale roster activity and permits a confirmed restart', async () => {
    vi.useFakeTimers()
    const sessionId = 'team-member:worker@team-workbench'
    const frame = workbench('v1', 'in_progress')
    getMemberTranscriptMock.mockResolvedValue({ messages: [], signature: 'tail', cursor: 'tail' })
    getWorkbenchMock.mockResolvedValueOnce({ ...frame, native: { state: 'running', pendingApprovalIds: [] } })
      .mockResolvedValueOnce({ ...frame, native: { state: 'stopped', pendingApprovalIds: [] } })
      .mockResolvedValueOnce({ ...frame, version: 'v2', native: { state: 'running', pendingApprovalIds: [] } })
    const store = useTeamStore.getState()
    await store.fetchWorkbench('team-workbench')
    store.openMemberSession(frame.team.members[1]!)
    try {
      await store.ensureMemberSession(sessionId)
      store.startMemberPolling(sessionId)
      await store.fetchWorkbench('team-workbench')
      await vi.advanceTimersByTimeAsync(1)
      expect(useTeamStore.getState().workbenchesBySession['lead-session']!.snapshots.at(-1)?.native?.state).toBe('stopped')
      const requests = getMemberTranscriptMock.mock.calls.length
      expect(requests).toBe(2)
      store.handleTeamUpdate('team-workbench', [{ agentId: 'worker@team-workbench', role: 'worker', status: 'running', activity: 'active' }])
      store.startMemberPolling(sessionId, true)
      await vi.advanceTimersByTimeAsync(4000)
      expect(getMemberTranscriptMock).toHaveBeenCalledTimes(requests)
      expect(useChatStore.getState().sessions[sessionId]?.chatState).toBe('idle')
      await store.fetchWorkbench('team-workbench')
      store.startMemberPolling(sessionId)
      await vi.advanceTimersByTimeAsync(1500)
      expect(getMemberTranscriptMock.mock.calls.length).toBeGreaterThan(requests)
    } finally {
      useTabStore.getState().closeTab(sessionId)
    }
  })

  it('keeps a restarting roster activity separate from working and stopped', async () => {
    const snapshot = workbench('v1', 'in_progress')
    getWorkbenchMock.mockResolvedValueOnce(snapshot)
    await useTeamStore.getState().fetchWorkbench('team-workbench')
    const worker = () => useTeamStore.getState().workbenchesBySession['lead-session']!.snapshots.at(-1)?.team.members[1]
    expect(worker()?.activity).toBeUndefined()

    useTeamStore.getState().handleTeamUpdate('team-workbench', [{
      agentId: 'worker@team-workbench', role: 'worker', status: 'running', activity: 'restarting',
    }])
    expect(worker()).toMatchObject({ status: 'running', activity: 'restarting' })

    // A watcher that cannot tell any more must not leave the stale marker.
    useTeamStore.getState().handleTeamUpdate('team-workbench', [
      { agentId: 'worker@team-workbench', role: 'worker', status: 'running', activity: 'idle' },
    ])
    expect(worker()?.activity).toBe('idle')
  })

  it('consumes one durable echo for only one repeated pending message', () => {
    const existing = [
      userMessage('pending-1', 'repeat this', 1_000, true),
      userMessage('pending-2', 'repeat this', 1_001, true),
    ]

    const merged = mergeMemberTranscriptDelta(
      existing,
      [userMessage('server-1', 'repeat this', 1_100)],
    )

    expect(merged.map(message => message.id)).toEqual(['server-1', 'pending-2'])
  })

  it('deduplicates a full transcript by identity without dropping a genuine repeat', () => {
    const transcript = [
      userMessage('server-1', 'same content', 1_000),
      userMessage('server-1', 'same content', 1_000),
      userMessage('server-2', 'same content', 1_100),
    ]

    const merged = mergeMemberTranscriptMessages([], transcript)

    expect(merged.map(message => message.id)).toEqual(['server-1', 'server-2'])
  })

  it('reconciles a steered send with its mailbox echo persisted minutes later', () => {
    // A steer sent mid-turn persists only when the member consumes its mailbox,
    // so the durable user echo can carry a timestamp minutes after the send.
    const existing = [
      userMessage('durable-1', 'queued output', 900),
      userMessage('pending-1', '改为 portal 渲染', 1_000, true),
    ]
    const delta = [
      { ...userMessage('server-echo', '改为 portal 渲染', 400_000), teammateFrom: 'user' },
    ]

    const merged = mergeMemberTranscriptDelta(existing, delta)

    expect(merged.map(message => message.id)).toEqual(['durable-1', 'server-echo'])
  })

  it('does not let an older identical user echo consume a newer pending send', () => {
    const existing = [
      userMessage('server-echo', '继续', 1_000),
      userMessage('pending-1', '继续', 400_000, true),
    ]

    const merged = mergeMemberTranscriptDelta(existing, [])

    expect(merged.map(message => message.id)).toEqual(['server-echo', 'pending-1'])
  })

  it('keeps a pending send unmatched by teammate-to-teammate rows', () => {
    const existing = [
      userMessage('pending-1', '重新跑一遍测试', 1_000, true),
    ]
    const delta = [
      { ...userMessage('server-1', '重新跑一遍测试', 1_100), teammateFrom: 'team-lead' },
    ]

    const merged = mergeMemberTranscriptDelta(existing, delta)

    expect(merged.map(message => message.id)).toEqual(['server-1', 'pending-1'])
  })

  describe('memberReplySettlement', () => {
    function assistantText(id: string, content: string, timestamp: number): UIMessage {
      return { id, type: 'assistant_text', content, timestamp }
    }

    function teammateUserEcho(id: string, content: string, timestamp: number): UIMessage {
      return { id, type: 'user_text', content, timestamp, teammateFrom: 'user' }
    }

    it('settles a steered turn whose prompt persisted late as a user echo', () => {
      const messages: UIMessage[] = [
        teammateUserEcho('echo-1', '补一下边界钳制', 400_000),
        assistantText('a1', '已补齐', 401_000),
      ]

      const settlement = memberReplySettlement(messages, {
        content: '补一下边界钳制',
        sentAt: 1_000,
        baselineMessageKeys: new Set(),
      })

      expect(settlement.settled).toBe(true)
      expect(settlement.promptKey).toContain('echo-1')
    })

    it('does not settle on a prompt row that predates the send', () => {
      const messages: UIMessage[] = [
        teammateUserEcho('echo-0', '继续', 1_000),
        assistantText('a0', '好的', 2_000),
      ]

      const settlement = memberReplySettlement(messages, {
        content: '继续',
        sentAt: 400_000,
        baselineMessageKeys: new Set(),
      })

      expect(settlement.settled).toBe(false)
    })

    it('bounds the settled turn at the next steered prompt', () => {
      const messages: UIMessage[] = [
        teammateUserEcho('echo-1', '第一步', 400_000),
        teammateUserEcho('echo-2', '第二步', 500_000),
        assistantText('a2', '完成第二步', 501_000),
      ]

      const settlement = memberReplySettlement(messages, {
        content: '第一步',
        sentAt: 1_000,
        baselineMessageKeys: new Set(),
      })

      expect(settlement.settled).toBe(false)
    })
  })

  it('starts the first transcript read on member selection and shares it with the mounted page', async () => {
    let resolveTranscript!: (value: { messages: [] }) => void
    getMemberTranscriptMock.mockReturnValue(new Promise((resolve) => {
      resolveTranscript = resolve
    }))
    const member = {
      agentId: 'worker@prefetch-team',
      name: 'worker',
      role: 'reviewer',
      status: 'running' as const,
    }
    const team = {
      name: 'prefetch-team',
      leadSessionId: 'prefetch-lead',
      members: [member],
    }

    useTeamStore.getState().openMemberSession(member, team)
    const pageLoad = useTeamStore.getState().ensureMemberSession('team-member:worker@prefetch-team')

    expect(getMemberTranscriptMock).toHaveBeenCalledTimes(1)
    resolveTranscript({ messages: [] })
    await pageLoad
  })

  it('resolves a member transcript from its lead session when another team is active', async () => {
    const member = {
      agentId: 'worker@team-a',
      name: 'worker-a',
      role: 'reviewer',
      status: 'running' as const,
    }
    const teamA = {
      name: 'team-a',
      leadSessionId: 'lead-a',
      members: [member],
    }
    getMemberTranscriptMock.mockResolvedValue({
      messages: [{
        id: 'team-a-message',
        type: 'assistant',
        content: [{ type: 'text', text: 'Team A transcript' }],
        timestamp: '2026-08-08T00:00:00.000Z',
      }],
    })
    useTeamStore.setState({
      activeTeam: {
        name: 'team-b',
        leadSessionId: 'lead-b',
        members: [{ agentId: 'worker@team-b', role: 'reviewer', status: 'running' }],
      },
      workbenchesBySession: {
        'lead-a': {
          teamName: 'team-a',
          loading: false,
          error: null,
          snapshots: [{
            version: 'team-a-v1',
            generatedAt: '2026-08-08T00:00:00.000Z',
            team: teamA,
            tasks: [],
            messages: [],
          }],
        },
      },
    })
    useTabStore.setState({
      tabs: [{
        sessionId: 'team-member:worker@team-a',
        title: 'worker-a',
        type: 'team-member',
        status: 'idle',
        sourceSessionId: 'lead-a',
        teamLeadSessionId: 'lead-a',
        teamMemberAgentId: member.agentId,
      }],
      activeTabId: 'team-member:worker@team-a',
    })

    await useTeamStore.getState().refreshMemberSession('team-member:worker@team-a')

    expect(getMemberTranscriptMock).toHaveBeenCalledWith(
      'team-a',
      'worker@team-a',
      { leadSessionId: 'lead-a' },
    )
    expect(useTeamStore.getState().getTeamByMemberSessionId('team-member:worker@team-a')?.name).toBe('team-a')
    expect(
      useChatStore.getState().sessions['team-member:worker@team-a']?.messages
        .some((message) => message.type === 'assistant_text' && message.content === 'Team A transcript'),
    ).toBe(true)
  })

  it('keeps polling the viewed member when a different team is deleted', async () => {
    vi.useFakeTimers()
    getMemberTranscriptMock.mockResolvedValue({ messages: [] })
    const viewedMember = {
      agentId: 'worker@team-b',
      name: 'worker-b',
      role: 'reviewer',
      status: 'running' as const,
    }
    const teamB = {
      name: 'team-b',
      leadSessionId: 'lead-b',
      members: [viewedMember],
    }
    useTeamStore.setState({
      activeTeam: teamB,
      memberTeamBySession: {
        'team-member:worker@team-a': {
          name: 'team-a',
          leadSessionId: 'lead-a',
          members: [{ agentId: 'worker@team-a', role: 'reviewer', status: 'running' }],
        },
      },
    })

    useTeamStore.getState().openMemberSession(viewedMember, teamB)
    await useTeamStore.getState().ensureMemberSession('team-member:worker@team-b')
    useTeamStore.getState().startMemberPolling('team-member:worker@team-b')
    const callsBeforeDelete = getMemberTranscriptMock.mock.calls.length

    useTeamStore.getState().handleTeamDeleted('team-a', 'lead-a')
    await vi.advanceTimersByTimeAsync(1_500)

    expect(getMemberTranscriptMock.mock.calls.length).toBe(callsBeforeDelete + 1)
    expect(getMemberTranscriptMock).toHaveBeenLastCalledWith(
      'team-b',
      'worker@team-b',
      expect.objectContaining({ leadSessionId: 'lead-b' }),
    )
  })

  it('coalesces concurrent member refreshes and permits the next refresh after completion', async () => {
    const slowTranscript = deferred<any>()
    getMemberTranscriptMock
      .mockReturnValueOnce(slowTranscript.promise)
      .mockResolvedValueOnce({
        messages: [{
          id: 'next-message',
          type: 'user',
          content: 'next',
          timestamp: '2026-01-01T00:00:02.000Z',
        }],
        signature: 'next-signature',
        cursor: 'next-cursor',
        afterOrdinal: 1,
      })
    useTeamStore.setState({
      activeTeam: {
        name: 'team-1',
        members: [{
          agentId: 'agent-1',
          role: 'worker',
          status: 'running',
        }],
      },
    })
    const sessionId = 'team-member:agent-1'

    const firstPoll = useTeamStore.getState().refreshMemberSession(sessionId)
    const joinedPoll = useTeamStore.getState().refreshMemberSession(sessionId)

    expect(joinedPoll).toBe(firstPoll)
    expect(getMemberTranscriptMock).toHaveBeenCalledTimes(1)

    slowTranscript.resolve({
      messages: [{
        id: 'slow-message',
        type: 'user',
        content: 'slow response',
        timestamp: '2026-01-01T00:00:01.000Z',
      }],
      signature: 'slow-signature',
      cursor: 'slow-cursor',
      afterOrdinal: 0,
    })
    await Promise.all([firstPoll, joinedPoll])

    expect(
      useChatStore.getState().sessions[sessionId]?.messages.map(message => message.id),
    ).toEqual(['slow-message'])

    await useTeamStore.getState().refreshMemberSession(sessionId)

    expect(getMemberTranscriptMock).toHaveBeenCalledTimes(2)
    expect(getMemberTranscriptMock.mock.calls[1]?.[2]).toMatchObject({
      signature: 'slow-signature',
      cursor: 'slow-cursor',
      afterOrdinal: 0,
    })
    expect(
      useChatStore.getState().sessions[sessionId]?.messages.map(message => message.id),
    ).toEqual(['slow-message', 'next-message'])
  })

  it('does not let a deleted team transcript overwrite a same-name recreation', async () => {
    const oldTranscript = deferred<any>()
    getMemberTranscriptMock
      .mockReturnValueOnce(oldTranscript.promise)
      .mockResolvedValueOnce({
        messages: [{
          id: 'new-incarnation-message',
          type: 'user',
          content: 'new incarnation',
          timestamp: '2026-08-10T00:00:03.000Z',
        }],
        signature: 'new-signature',
        cursor: 'new-cursor',
        afterOrdinal: 0,
      })
    getTeamMock.mockReturnValue(new Promise(() => {}))
    getWorkbenchMock.mockReturnValue(new Promise(() => {}))
    const oldIncarnationId = 'old-incarnation'
    const newIncarnationId = 'new-incarnation'
    const oldTeam = {
      name: 'reused-team',
      leadSessionId: 'lead-reused',
      incarnationId: oldIncarnationId,
      createdAt: '2026-08-10T00:00:00.000Z',
      members: [{
        agentId: 'worker@reused-team',
        role: 'worker',
        status: 'running' as const,
      }],
    }
    const oldSessionId = memberSessionId('worker@reused-team', oldIncarnationId)
    useTeamStore.setState({ activeTeam: oldTeam })

    const staleRequest = useTeamStore.getState().refreshMemberSession(oldSessionId)
    useTeamStore.getState().handleTeamDeleted(
      'reused-team',
      'lead-reused',
      { incarnationId: oldIncarnationId, createdAt: Date.parse(oldTeam.createdAt) },
    )
    useTeamStore.getState().handleTeamCreated(
      'reused-team',
      'lead-reused',
      { incarnationId: newIncarnationId, createdAt: Date.parse('2026-08-10T00:00:02.000Z') },
    )
    const recreatedTeam = {
      ...oldTeam,
      incarnationId: newIncarnationId,
      createdAt: '2026-08-10T00:00:02.000Z',
    }
    const newSessionId = memberSessionId('worker@reused-team', newIncarnationId)
    useTeamStore.setState({
      activeTeam: recreatedTeam,
      memberTeamBySession: { [newSessionId]: recreatedTeam },
    })
    await useTeamStore.getState().refreshMemberSession(newSessionId)
    expect(getMemberTranscriptMock.mock.calls[1]?.[2]).toMatchObject({
      leadSessionId: 'lead-reused',
      incarnationId: newIncarnationId,
    })
    oldTranscript.resolve({
      messages: [{
        id: 'old-incarnation-message',
        type: 'user',
        content: 'old incarnation',
        timestamp: '2026-08-10T00:00:01.000Z',
      }],
      signature: 'old-signature',
      cursor: 'old-cursor',
      afterOrdinal: 0,
    })
    await staleRequest

    expect(
      useChatStore.getState().sessions[newSessionId]?.messages.map((message) => message.id),
    ).toEqual(['new-incarnation-message'])
    expect(useChatStore.getState().sessions[oldSessionId]).toBeUndefined()
  })

  it('starts a recreated member empty when its first transcript request rejects', async () => {
    getMemberTranscriptMock
      .mockResolvedValueOnce({
        messages: [{
          id: 'old-durable',
          type: 'assistant',
          content: 'old durable content',
          timestamp: '2026-08-10T00:00:01.000Z',
        }],
      })
      .mockRejectedValueOnce(new Error('new transcript not durable yet'))
    getTeamMock.mockReturnValue(new Promise(() => {}))
    getWorkbenchMock.mockReturnValue(new Promise(() => {}))
    const member = {
      agentId: 'worker@aba-team',
      role: 'worker',
      status: 'running' as const,
    }
    const oldTeam = {
      name: 'aba-team',
      leadSessionId: 'shared-lead',
      incarnationId: 'incarnation-old',
      createdAt: '2026-08-10T00:00:00.000Z',
      members: [member],
    }
    const oldSessionId = memberSessionId(member.agentId, oldTeam.incarnationId)
    useTeamStore.setState({
      activeTeam: oldTeam,
      memberTeamBySession: { [oldSessionId]: oldTeam },
    })
    await useTeamStore.getState().refreshMemberSession(oldSessionId)
    useChatStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        [oldSessionId]: {
          ...state.sessions[oldSessionId]!,
          messages: [
            ...state.sessions[oldSessionId]!.messages,
            userMessage('old-pending', 'old pending content', Date.now(), true),
          ],
          backgroundAgentTasks: {
            oldTask: {
              taskId: 'oldTask',
              status: 'running',
              startedAt: 1,
              updatedAt: 2,
            },
          },
        },
      },
    }))

    useTeamStore.getState().handleTeamDeleted(
      oldTeam.name,
      oldTeam.leadSessionId,
      { incarnationId: oldTeam.incarnationId },
    )
    useTeamStore.getState().handleTeamCreated(
      oldTeam.name,
      oldTeam.leadSessionId,
      { incarnationId: 'incarnation-new', createdAt: Date.now() },
    )
    const newTeam = {
      ...oldTeam,
      incarnationId: 'incarnation-new',
      createdAt: '2026-08-10T00:00:03.000Z',
    }
    const newSessionId = memberSessionId(member.agentId, newTeam.incarnationId)
    useTeamStore.setState({
      activeTeam: newTeam,
      memberTeamBySession: { [newSessionId]: newTeam },
    })

    await useTeamStore.getState().refreshMemberSession(newSessionId)

    expect(useChatStore.getState().sessions[oldSessionId]).toBeUndefined()
    expect(useChatStore.getState().sessions[newSessionId]).toMatchObject({
      messages: [],
      backgroundAgentTasks: {},
      agentTaskNotifications: {},
    })
  })

  it('replaces a cursor-backed transcript when a legacy sidecar omits cursor metadata', async () => {
    const fullSnapshot = {
      messages: [
        {
          id: 'deleted-message',
          type: 'user',
          content: 'removed by the legacy full snapshot',
          timestamp: '2026-01-01T00:00:01.000Z',
        },
        {
          id: 'kept-message',
          type: 'user',
          content: 'still present',
          timestamp: '2026-01-01T00:00:02.000Z',
        },
      ],
      signature: 'cursor-signature',
      cursor: 'cursor-token',
      afterOrdinal: 1,
    }
    const legacySnapshot = {
      messages: [{
        id: 'kept-message',
        type: 'user',
        content: 'still present',
        timestamp: '2026-01-01T00:00:02.000Z',
      }],
    }
    getMemberTranscriptMock
      .mockResolvedValueOnce(fullSnapshot)
      .mockResolvedValueOnce(legacySnapshot)
      .mockResolvedValueOnce(legacySnapshot)
    useTeamStore.setState({
      activeTeam: {
        name: 'team-legacy',
        members: [{
          agentId: 'agent-legacy',
          role: 'worker',
          status: 'running',
        }],
      },
    })
    const sessionId = 'team-member:agent-legacy'

    await useTeamStore.getState().refreshMemberSession(sessionId)
    await useTeamStore.getState().refreshMemberSession(sessionId)

    expect(getMemberTranscriptMock.mock.calls[1]?.[2]).toMatchObject({
      signature: 'cursor-signature',
      cursor: 'cursor-token',
      afterOrdinal: 1,
    })
    expect(
      useChatStore.getState().sessions[sessionId]?.messages.map(message => message.id),
    ).toEqual(['kept-message'])

    await useTeamStore.getState().refreshMemberSession(sessionId)
    expect(getMemberTranscriptMock.mock.calls[2]?.[2]).toEqual({})
  })

  it('keeps polling an idle member tab so a resumed reply appears in the same conversation', async () => {
    vi.useFakeTimers()
    getMemberTranscriptMock
      .mockResolvedValueOnce({
        messages: [{
          id: 'before-resume',
          type: 'assistant',
          content: [{ type: 'text', text: 'Initial review complete.' }],
          timestamp: '2026-01-01T00:00:01.000Z',
        }],
        signature: 'signature-1',
        cursor: 'cursor-1',
        afterOrdinal: 0,
      })
      .mockResolvedValueOnce({
        messages: [{
          id: 'after-resume',
          type: 'assistant',
          content: [{ type: 'text', text: 'Follow-up review complete.' }],
          timestamp: '2026-01-01T00:00:02.000Z',
        }],
        signature: 'signature-2',
        cursor: 'cursor-2',
        afterOrdinal: 1,
      })
    const member = {
      agentId: 'idle-worker@team-idle',
      name: 'idle-worker',
      role: 'security-reviewer',
      status: 'idle' as const,
    }
    getTeamMock.mockResolvedValue({
      name: 'team-idle',
      leadAgentId: 'lead@team-idle',
      members: [member],
    })

    await useTeamStore.getState().fetchTeamDetail('team-idle')
    useTeamStore.getState().openMemberSession(member)
    await useTeamStore.getState().ensureMemberSession('team-member:idle-worker@team-idle')
    const firstAssistantId = useChatStore.getState()
      .sessions['team-member:idle-worker@team-idle']?.messages
      .find((message) => message.type === 'assistant_text')?.id
    useTeamStore.getState().startMemberPolling('team-member:idle-worker@team-idle')
    expect(getMemberTranscriptMock).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1_500)

    expect(getMemberTranscriptMock).toHaveBeenCalledTimes(2)
    expect(
      useChatStore.getState().sessions['team-member:idle-worker@team-idle']?.messages
        .filter(message => message.type === 'assistant_text')
        .map(message => message.content),
    ).toEqual(['Initial review complete.', 'Follow-up review complete.'])
    expect(
      useChatStore.getState().sessions['team-member:idle-worker@team-idle']?.messages
        .find((message) => (
          message.type === 'assistant_text' &&
          message.transcriptMessageId === 'before-resume'
        ))?.id,
    ).toBe(firstAssistantId)
  })

  describe('member executions', () => {
    const selection = { providerId: 'fixture', modelId: 'new-model' }
    const agentId = 'worker@team-workbench'
    const tabId = memberSessionId(agentId, 'run')

    function execution(sessionId: string) {
      const frame = workbench(sessionId, 'in_progress')
      frame.team.incarnationId = 'run'
      frame.team.members[1] = { ...frame.team.members[1]!, sessionId, model: 'original' }
      return frame
    }

    beforeEach(() => {
      getMemberTranscriptMock.mockResolvedValue({ messages: [] })
      const { tabs, activeTabId } = useTabStore.getState()
      return () => useTabStore.setState({ tabs, activeTabId })
    })

    it('matches member approvals by current execution and request owner through same-name collisions', () => {
      const a = execution('cli-A')
      const tab = {
        type: 'team-member' as const, sessionId: tabId, teamMemberAgentId: agentId,
        teamLeadSessionId: 'lead-session', teamIncarnationId: 'run',
      }
      const leader = { requestId: 'lead', toolName: 'AskUserQuestion', toolUseId: 'shared', displayName: 'worker', input: {} }
      const mine = { ...leader, requestId: 'mine', agentId }
      const other = { ...leader, requestId: 'other', agentId: 'other@team-workbench' }
      const roster = { ...a.team, members: [...a.team.members, {
        ...a.team.members[1]!, agentId: other.agentId, sessionId: 'cli-B',
      }] }
      useTeamStore.setState({ activeTeam: roster, memberTeamBySession: { [tabId]: a.team } })
      const match = (requests = [other, mine]) =>
        memberQuestionForTab(useTeamStore.getState(), tab, 'shared', requests)
      expect(match()).toBe(mine)
      expect(match([other])).toBeNull()
      expect(match([mine, { ...mine, requestId: 'another' }])).toBeNull()
      expect(memberQuestionForTab(useTeamStore.getState(), tab, 'shared', [leader])).toBeNull()
      const runtime = { providerId: 'fixture', modelId: 'fixture' }
      const worker = {
        id: 'worker', name: 'worker', sessionId: 'cli-A', state: 'waiting_approval' as const,
        selectable: false, runtime, requestIds: ['lead'],
      }
      const entry = {
        plan: {
          schemaVersion: 1 as const, planId: 'plan', sessionId: 'lead-session', teamName: roster.name,
          incarnationId: 'run', revision: 1, state: 'running' as const, workDir: '/fixture',
          members: [], tasks: [], leaderRuntime: runtime, createdAt: 1, updatedAt: 2,
        },
        control: { revision: 1, state: 'running' as const, members: [worker] },
        loading: false, busy: false, conflict: false, error: null,
      }
      expect(memberQuestionForTab(useTeamStore.getState(), tab, 'shared', [leader], entry)).toBe(leader)
      entry.control.members.push({ ...worker, sessionId: 'cli-B' })
      expect(memberQuestionForTab(useTeamStore.getState(), tab, 'shared', [leader], entry)).toBeNull()
      expect(memberQuestionForTab(useTeamStore.getState(), { ...tab, teamIncarnationId: 'elsewhere' }, 'shared', [mine])).toBeNull()
      useTeamStore.setState({ activeTeam: execution('cli-next').team })
      expect(match()).toBeNull()
    })

    it('pins history, paging and delayed responses to the selected member execution', async () => {
      const a = execution('cli-A')
      const b = execution('cli-B')
      const store = useTeamStore.getState()
      const row = (id: string) => ({ id, type: 'user', content: id, timestamp: '2026-08-08T00:00:00.000Z' })
      const page = { nextCursor: 'older', hasMore: true, historyComplete: false, omittedOversizedEntries: 0 }
      const oldPage = deferred<{ messages: ReturnType<typeof row>[] }>()
      getMemberTranscriptMock.mockResolvedValueOnce({
        memberSessionId: 'cli-A', messages: [row('A')], signature: 'sig-A', cursor: 'tail-A', afterOrdinal: 0, page,
        ownerAgentIds: ['fragment-A'], taskAnchors: [{ taskId: '1', messageId: 'A', status: 'in_progress' }],
      }).mockResolvedValueOnce({ messages: [row('unverified B')] }).mockReturnValueOnce(oldPage.promise)
        .mockResolvedValueOnce({ messages: [row('B')], signature: 'sig-B', cursor: 'tail-B', afterOrdinal: 0 })
      getWorkbenchMock.mockResolvedValue(b)
      await store.fetchWorkbench(b.team.name)
      store.openMemberSession(a.team.members[1]!, a.team, a)
      await store.ensureMemberSession(tabId)
      const identity = { leadSessionId: 'lead-session', incarnationId: 'run', memberSessionId: 'cli-A' }
      expect(getMemberTranscriptMock.mock.calls[0]?.[2]).toEqual(identity)
      await store.refreshMemberSession(tabId)
      expect(getMemberTranscriptMock.mock.calls[1]?.[2]).toMatchObject({ ...identity, cursor: 'tail-A' })
      expect(useChatStore.getState().sessions[tabId]?.messages.map(m => m.id)).toEqual(['A'])
      const older = store.loadOlderMemberHistory(tabId)
      await Promise.resolve()
      expect(getMemberTranscriptMock.mock.calls[2]?.[2]).toEqual({ ...identity, olderCursor: 'older' })

      store.openCurrentMemberExecution(tabId)
      expect(useChatStore.getState().sessions[tabId]?.messages ?? []).toEqual([])
      expect(useTeamStore.getState().memberOwnerAgentIdsBySession[tabId]).toBeUndefined()
      expect(useTeamStore.getState().memberTaskAnchorsBySession[tabId]).toBeUndefined()
      await store.ensureMemberSession(tabId)
      expect(getMemberTranscriptMock.mock.calls[3]?.[2]).toEqual({ ...identity, memberSessionId: 'cli-B' })
      oldPage.resolve({ messages: [row('late A')] })
      await older
      const current = useChatStore.getState().sessions[tabId]!
      expect(current.historyPage).toBeUndefined()
      expect(current.messages.map(m => m.id)).toEqual(['B'])
      expect(store.getMemberWriteAccess(tabId)).toBe('current')
    })

    it.each(['success', 'failure', 'legacy'])('finishes archived paging on %s when another lead creates a same-name team', async outcome => {
      const archive = { ...execution('cli-A'), deletedAt: '2026-08-08T00:00:03.000Z' }
      const member = archive.team.members[1]!
      member.status = 'completed'
      if (outcome === 'legacy') delete archive.team.incarnationId
      const archivedTab = memberSessionId(agentId, archive.team.incarnationId)
      const live = execution('cli-B')
      live.team.leadSessionId = 'second-lead'
      live.team.incarnationId = 'run-2'
      const row = (id: string) => ({ id, type: 'user', content: id, timestamp: archive.deletedAt })
      const tail = {
        memberSessionId: 'cli-A', messages: [row('tail')], signature: 'sig-A', cursor: 'tail-A', afterOrdinal: 1,
        page: { nextCursor: 'older-A', hasMore: true, historyComplete: false, omittedOversizedEntries: 0 },
      }
      const head = { ...tail, messages: [row('head')], page: { ...tail.page, nextCursor: null, hasMore: false } }
      const older = deferred<typeof head>()
      getMemberTranscriptMock.mockResolvedValueOnce(tail).mockReturnValueOnce(older.promise)
      const store = useTeamStore.getState()
      store.openMemberSession(member, archive.team, archive)
      await store.ensureMemberSession(archivedTab)
      const session = () => useChatStore.getState().sessions[archivedTab]!
      const request = useChatStore.getState().loadOlderHistory(archivedTab)
      await Promise.resolve()
      expect(session().historyPageLoading).toBe(true)

      getTeamMock.mockResolvedValueOnce(live.team)
      getWorkbenchMock.mockResolvedValueOnce(live)
      store.handleTeamCreated(live.team.name, live.team.leadSessionId, { incarnationId: live.team.incarnationId })
      if (outcome === 'failure') older.reject(new Error('Archive read failed'))
      else older.resolve(head)
      await request
      expect(session().historyPageLoading).toBe(false)
      if (outcome !== 'success') {
        expect(session().messages.map(message => message.id)).toEqual(['tail'])
        if (outcome === 'failure') expect(session().historyError).toBe('Archive read failed')
        getMemberTranscriptMock.mockResolvedValueOnce(head)
        await useChatStore.getState().loadOlderHistory(archivedTab)
      }
      expect(getMemberTranscriptMock.mock.calls.at(-1)?.[2]).toMatchObject({
        leadSessionId: 'lead-session', memberSessionId: 'cli-A', olderCursor: 'older-A',
        ...(outcome !== 'legacy' ? { incarnationId: 'run' } : {}),
      })
      expect(session().messages.map(message => message.id)).toEqual(['head', 'tail'])
      expect(useTeamStore.getState().workbenchesBySession['second-lead']?.snapshots).toEqual([live])
    })

    it('keeps confirmed legacy history when the roster gains a CLI during a read', async () => {
      const a = execution('cli-A')
      delete a.team.members[1]!.sessionId
      const b = execution('cli-B')
      const store = useTeamStore.getState()
      const row = (id: string) => ({ id, type: 'user', content: id, timestamp: '2026-08-08T00:00:00.000Z' })
      const pending = deferred<{ messages: ReturnType<typeof row>[] }>()
      getMemberTranscriptMock.mockResolvedValueOnce({ messages: [row('confirmed')] })
        .mockReturnValueOnce(pending.promise)
      store.openMemberSession(a.team.members[1]!, a.team, a)
      await store.ensureMemberSession(tabId)
      const poll = store.refreshMemberSession(tabId)
      getWorkbenchMock.mockResolvedValue(b)
      await store.fetchWorkbench(b.team.name)
      store.handleTeamUpdate(b.team.name, [{ agentId, role: 'worker', status: 'error', lastError: 'B only' }])
      pending.resolve({ messages: [row('unverified')] })
      await poll
      await store.refreshMemberSession(tabId)
      expect(getMemberTranscriptMock).toHaveBeenCalledTimes(2)
      expect(useChatStore.getState().sessions[tabId]?.messages.map(m => m.id)).toEqual(['confirmed'])
      expect(store.getMemberBySessionId(tabId)?.lastError).toBeUndefined()
      expect(store.getMemberWriteAccess(tabId)).toBe('changed')
    })

    it('starts B immediately while the first read of A is still pending', async () => {
      const a = execution('cli-A')
      const b = execution('cli-B')
      const store = useTeamStore.getState()
      const first = deferred<{ messages: []; ownerAgentIds: string[] }>()
      getMemberTranscriptMock.mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce({ messages: [], ownerAgentIds: ['B'] })
      store.openMemberSession(a.team.members[1]!, a.team, a)
      const oldRead = store.ensureMemberSession(tabId)
      getWorkbenchMock.mockResolvedValueOnce(b)
      await store.fetchWorkbench(b.team.name)
      store.openMemberSession(b.team.members[1]!, b.team, b)
      expect(getMemberTranscriptMock).toHaveBeenCalledTimes(2)
      await store.ensureMemberSession(tabId)
      first.resolve({ messages: [], ownerAgentIds: ['A'] })
      await oldRead
      expect(useTeamStore.getState().memberOwnerAgentIdsBySession[tabId]).toEqual(['B'])
      expect(store.getMemberWriteAccess(tabId)).toBe('current')
    })

    it.each(['opened', 'latest', 'stopped', 'detail'] as const)(
      'refuses native member writes with only the %s evidence and still reads the transcript',
      async evidence => {
        const frame = workbench('v1', 'in_progress')
        const member = frame.team.members[1]!
        frame.team.incarnationId = 'run'
        member.status = 'idle'
        member.activity = 'idle'
        if (evidence === 'detail') {
          frame.team.name = 'native-swarm-' + 'a'.repeat(64)
          member.agentId = 'worker@' + frame.team.name
        } else {
          frame.native = { state: evidence === 'stopped' ? 'stopped' : 'running', pendingApprovalIds: ['approval'] }
        }
        const store = useTeamStore.getState()
        if (evidence === 'latest' || evidence === 'stopped') {
          getWorkbenchMock.mockResolvedValueOnce(frame)
          await store.fetchWorkbench(frame.team.name)
        }
        const sessionId = memberSessionId(member.agentId, frame.team.incarnationId)
        store.openMemberSession(member, frame.team, evidence === 'opened' ? frame : undefined)
        await store.ensureMemberSession(sessionId)
        getMemberTranscriptMock.mockClear()
        await expect(store.sendMessageToMember(sessionId, 'Review')).rejects.toMatchObject({ status: 409 })
        await expect(store.updateMemberRuntime(sessionId, selection)).rejects.toMatchObject({ status: 409 })
        expect(store.getMemberWriteAccess(sessionId)).toBe(evidence === 'stopped' ? 'unavailable' : 'readonly')
        expect(sendMemberMessageMock).not.toHaveBeenCalled()
        expect(updateMemberRuntimeMock).not.toHaveBeenCalled()
        expect(getMemberTranscriptMock).not.toHaveBeenCalled()
        await store.refreshMemberSession(sessionId)
        expect(getMemberTranscriptMock).toHaveBeenCalledExactlyOnceWith(
          frame.team.name, member.agentId, expect.objectContaining({ leadSessionId: 'lead-session', incarnationId: 'run' }),
        )
      },
    )

    it('keeps a similarly named ordinary team writable', async () => {
      const frame = execution('cli-A')
      frame.team.name = 'native-swarm-' + 'a'.repeat(63)
      const store = useTeamStore.getState()
      store.openMemberSession(frame.team.members[1]!, frame.team)
      expect(store.getMemberWriteAccess(tabId)).toBe('current')
      await store.sendMessageToMember(tabId, 'Review')
      expect(sendMemberMessageMock).toHaveBeenCalledExactlyOnceWith(
        frame.team.name, agentId, 'Review', { incarnationId: 'run', sessionId: 'cli-A' },
      )
    })

    it('restores an unsent native message as a draft without replacing a newer edit', async () => {
      vi.useFakeTimers()
      const frame = workbench('v1', 'in_progress')
      frame.team.incarnationId = 'run'
      frame.team.members[1]!.status = 'idle'
      frame.native = { state: 'observed', pendingApprovalIds: [] }
      const store = useTeamStore.getState()
      store.openMemberSession(frame.team.members[1]!, frame.team, frame)
      await store.ensureMemberSession(tabId)
      const chat = useChatStore.getState()
      const session = () => useChatStore.getState().sessions[tabId]!
      chat.sendMessage(tabId, 'Review')
      await vi.advanceTimersByTimeAsync(0)
      expect(session().composerDraft?.input).toBe('Review')
      chat.sendMessage(tabId, 'Another')
      chat.setComposerDraft(tabId, { input: 'New draft', attachments: [] })
      await vi.advanceTimersByTimeAsync(0)
      expect(session().composerDraft?.input).toBe('New draft')
      expect(session().messages.filter(message => message.type === 'user_text')).toEqual([])
      expect(session().chatState).toBe('idle')
      expect(sendMemberMessageMock).not.toHaveBeenCalled()
    })

    it('rechecks both write targets when the same agent changes CLI session', async () => {
      const a = execution('cli-A')
      const b = execution('cli-B')
      const store = useTeamStore.getState()
      store.openMemberSession(a.team.members[1]!, a.team, a)
      getWorkbenchMock.mockResolvedValue(b)
      await store.fetchWorkbench(b.team.name)
      await expect(store.sendMessageToMember(tabId, 'For A')).rejects.toThrow()
      await expect(store.updateMemberRuntime(tabId, selection)).rejects.toThrow()
      expect(sendMemberMessageMock).not.toHaveBeenCalled()
      expect(updateMemberRuntimeMock).not.toHaveBeenCalled()

      store.openMemberSession(b.team.members[1]!)
      await store.sendMessageToMember(tabId, 'For B')
      expect(sendMemberMessageMock.mock.calls).toEqual([
        [b.team.name, agentId, 'For B', { incarnationId: 'run', sessionId: 'cli-B' }],
      ])
      expect(useTeamStore.getState().memberSnapshotBySession[tabId]?.team.members[1]?.sessionId).not.toBe('cli-A')
    })

    it('keeps the clicked execution when the activity row predates the active roster', async () => {
      const a = execution('cli-A')
      const b = execution('cli-B')
      useTeamStore.setState({ activeTeam: b.team })
      const store = useTeamStore.getState()
      store.openMemberSession(a.team.members[1]!)
      await expect(store.sendMessageToMember(tabId, 'For A')).rejects.toThrow()
      expect(sendMemberMessageMock).not.toHaveBeenCalled()
      store.openCurrentMemberExecution(tabId)
      await store.sendMessageToMember(tabId, 'For B')
      expect(sendMemberMessageMock.mock.calls).toEqual([
        [b.team.name, agentId, 'For B', { incarnationId: 'run', sessionId: 'cli-B' }],
      ])
    })

    it.each([null, 'beta'])('clears the previous provider label on a switch to %s even when refresh fails', async providerId => {
      const frame = execution('cli-A')
      const worker = { ...frame.team.members[1]!, providerId: 'alpha', providerName: 'Alpha', effortLevel: 'high' }
      frame.team.members[1] = worker
      const store = useTeamStore.getState()
      getWorkbenchMock.mockResolvedValueOnce(frame).mockRejectedValueOnce(new Error('Archive unavailable'))
      updateMemberRuntimeMock.mockResolvedValueOnce({ member: { agentId, model: 'model-b', providerId } })
      await store.fetchWorkbench(frame.team.name)
      store.openMemberSession(worker, frame.team, frame)
      await store.updateMemberRuntime(tabId, { providerId, modelId: 'model-b' })

      const state = useTeamStore.getState()
      const timeline = state.workbenchesBySession['lead-session']!
      expect(timeline.error).toBe('Archive unavailable')
      for (const team of [state.activeTeam, state.memberTeamBySession[tabId], timeline.snapshots[0]!.team]) {
        const member = team!.members[1]!
        expect(member).toMatchObject({ sessionId: 'cli-A', model: 'model-b', providerId })
        expect(member.providerName).toBeUndefined()
        expect(member.effortLevel).toBeUndefined()
      }
      expect(worker.providerName).toBe('Alpha')
    })

    it('ignores a late model change after reopening the same member in another execution', async () => {
      const a = execution('cli-A')
      const b = execution('cli-B')
      const store = useTeamStore.getState()
      const update = deferred<{ member: { agentId: string; model: string } }>()
      updateMemberRuntimeMock.mockReturnValueOnce(update.promise)
      getWorkbenchMock.mockResolvedValueOnce(a).mockResolvedValueOnce(b)
      await store.fetchWorkbench(a.team.name)
      store.openMemberSession(a.team.members[1]!, a.team, a)
      const saving = store.updateMemberRuntime(tabId, selection)
      expect(updateMemberRuntimeMock).toHaveBeenCalledWith(a.team.name, agentId, {
        ...selection, incarnationId: 'run', sessionId: 'cli-A',
      })
      await store.fetchWorkbench(b.team.name)
      store.openMemberSession(b.team.members[1]!, b.team, b)
      update.resolve({ member: { agentId, model: selection.modelId } })
      await saving
      const state = useTeamStore.getState()
      for (const team of [
        state.activeTeam, state.memberTeamBySession[tabId],
        state.workbenchesBySession['lead-session']?.snapshots.at(-1)?.team,
      ]) {
        expect(team?.members[1]).toMatchObject({ sessionId: 'cli-B', model: 'original' })
      }
      expect(getWorkbenchMock).toHaveBeenCalledTimes(2)
    })

    it('requires a refreshed roster and ignores a late runtime change when the connection reuses all member IDs', async () => {
      const previous = execution('cli-A')
      const next = execution('cli-A')
      next.team.members[1]!.model = 'current-host'
      getWorkbenchMock.mockResolvedValueOnce(previous).mockResolvedValueOnce(next)
      const update = deferred<{ member: { agentId: string; model: string } }>()
      updateMemberRuntimeMock.mockReturnValueOnce(update.promise)
      const store = useTeamStore.getState()
      await store.fetchWorkbench(previous.team.name)
      store.openMemberSession(previous.team.members[1]!, previous.team, previous)
      const saving = store.updateMemberRuntime(tabId, selection)

      endConnection()
      expect.soft(store.getMemberWriteAccess(tabId)).toBe('readonly')
      await expect.soft(store.sendMessageToMember(tabId, 'Stale')).rejects.toMatchObject({ status: 409 })
      expect.soft(sendMemberMessageMock).not.toHaveBeenCalled()
      await store.fetchWorkbench(next.team.name)
      store.openMemberSession(next.team.members[1]!, next.team, next)
      expect(store.getMemberWriteAccess(tabId)).toBe('current')
      update.resolve({ member: { agentId, model: selection.modelId } })
      await saving
      expect(store.getMemberBySessionId(tabId)?.model).toBe('current-host')
      expect(getWorkbenchMock).toHaveBeenCalledTimes(2)
    })

    it('allows a unique legacy target and refuses ambiguous copies of its full agent ID', async () => {
      const frame = workbench('v1', 'in_progress')
      const worker = frame.team.members[1]!
      const legacyTab = memberSessionId(agentId)
      const store = useTeamStore.getState()
      store.openMemberSession(worker, frame.team)
      updateMemberRuntimeMock.mockResolvedValue({ member: { agentId, model: selection.modelId } })
      getWorkbenchMock.mockResolvedValue(frame)
      await store.sendMessageToMember(legacyTab, 'Legacy')
      await store.updateMemberRuntime(legacyTab, selection)
      expect(sendMemberMessageMock.mock.calls).toEqual([[frame.team.name, agentId, 'Legacy']])
      expect(updateMemberRuntimeMock.mock.calls).toEqual([[frame.team.name, agentId, selection]])

      const ambiguous = workbench('v2', 'in_progress')
      ambiguous.team.members.push({ ...worker, sessionId: 'other' })
      getWorkbenchMock.mockResolvedValue(ambiguous)
      await store.fetchWorkbench(frame.team.name)
      await expect(store.sendMessageToMember(legacyTab, 'Ambiguous')).rejects.toThrow()
      await expect(store.updateMemberRuntime(legacyTab, selection)).rejects.toThrow()
      expect(sendMemberMessageMock).toHaveBeenCalledTimes(1)
      expect(updateMemberRuntimeMock).toHaveBeenCalledTimes(1)
    })
  })

  describe('member polling ownership', () => {
    const backend: TeamMember = {
      agentId: 'backend-dev@project', role: 'backend-dev', sessionId: 'backend-cli', status: 'idle',
    }
    const frontend: TeamMember = {
      agentId: 'frontend-dev@project', role: 'frontend-dev', sessionId: 'frontend-cli', status: 'idle',
    }
    const team = {
      name: 'project', incarnationId: 'run-1', leadSessionId: 'project-lead', members: [backend, frontend],
    }

    beforeEach(() => {
      vi.useFakeTimers()
      getMemberTranscriptMock.mockResolvedValue({ messages: [] })
      const { tabs, activeTabId } = useTabStore.getState()
      return () => useTabStore.setState({ tabs, activeTabId })
    })

    async function viewMember(member: TeamMember, roster = team) {
      const store = useTeamStore.getState()
      useTabStore.getState().openTeamWorkbenchTab(roster.leadSessionId)
      store.openMemberSession(member, roster)
      const tabId = memberSessionId(member.agentId, roster.incarnationId)
      const initialRead = store.ensureMemberSession(tabId)
      if (member.status === 'running' || member.status === 'idle') store.startMemberPolling(tabId)
      await initialRead
      return tabId
    }

    function holdDelivery() {
      const delivery = deferred<{ ok: true }>()
      sendMemberMessageMock.mockReturnValueOnce(delivery.promise)
      return () => delivery.resolve({ ok: true })
    }

    function transcriptReadTargets() {
      return getMemberTranscriptMock.mock.calls.map(([, agentId]) => agentId)
    }

    function replyToBackend() {
      const timestamp = new Date().toISOString()
      return {
        messages: [
          { id: 'echo', type: 'user', content: 'Check the API', timestamp },
          { id: 'reply', type: 'assistant', content: [{ type: 'text', text: 'API ready' }], timestamp },
        ],
      }
    }

    it.each(['before', 'after'])('keeps polling B when A is acknowledged %s switching to B', async (order) => {
      const deliver = holdDelivery()
      const a = await viewMember(backend)
      useChatStore.getState().sendMessage(a, 'Check the API')

      async function acknowledge() {
        getMemberTranscriptMock.mockResolvedValueOnce(replyToBackend())
        deliver()
        await vi.advanceTimersByTimeAsync(0)
      }

      if (order === 'before') await acknowledge()
      const b = await viewMember(frontend)
      const draft = { input: 'Review the UI', attachments: [] }
      useChatStore.getState().setComposerDraft(b, draft)
      if (order === 'after') await acknowledge()

      expect(useChatStore.getState().sessions[a]).toMatchObject({
        chatState: 'idle',
        messages: [{ id: 'echo' }, { type: 'assistant_text', content: 'API ready' }],
      })
      expect(transcriptReadTargets()).toEqual(
        order === 'before'
          ? [backend.agentId, backend.agentId, frontend.agentId]
          : [backend.agentId, frontend.agentId, backend.agentId],
      )
      const reads: string[][] = []
      for (const id of ['first', 'next']) {
        getMemberTranscriptMock.mockClear()
        getMemberTranscriptMock.mockResolvedValueOnce({
          messages: [{
            id, type: 'assistant', content: [{ type: 'text', text: id }], timestamp: new Date().toISOString(),
          }],
          signature: 'frontend', cursor: id, afterOrdinal: 0,
        })
        await vi.advanceTimersByTimeAsync(1_500)
        reads.push(transcriptReadTargets())
      }
      expect(useTabStore.getState().activeTabId).toBe(b)
      expect(sendMemberMessageMock.mock.calls).toEqual([
        ['project', backend.agentId, 'Check the API', { incarnationId: 'run-1', sessionId: 'backend-cli' }],
      ])
      expect(reads).toEqual([[frontend.agentId], [frontend.agentId]])
      expect(vi.getTimerCount()).toBe(1)
      expect(useChatStore.getState().sessions[b]).toMatchObject({
        composerDraft: draft,
        messages: [{ content: 'first' }, { content: 'next' }],
      })
    })

    it('keeps polling a retrying member when a hidden member requests a restart', async () => {
      const retrying = { ...frontend, autoRetry: { attempt: 1, max: 5, nextAt: Date.now() + 15_000 } }
      const roster = { ...team, members: [backend, retrying] }
      const a = await viewMember(backend, roster)
      const b = await viewMember(retrying, roster)
      getMemberTranscriptMock.mockClear()
      useTeamStore.getState().startMemberPolling(a)
      await vi.advanceTimersByTimeAsync(1_500)
      expect(useTabStore.getState().activeTabId).toBe(b)
      expect(transcriptReadTargets()).toEqual([frontend.agentId])
    })

    it('resumes a failed A on delivery after A → B → A and stops when A is hidden', async () => {
      const failed: TeamMember = { ...backend, status: 'error', lastError: 'Overloaded' }
      const roster = { ...team, members: [failed, frontend] }
      const deliver = holdDelivery()
      const a = await viewMember(failed, roster)
      const send = useTeamStore.getState().sendMessageToMember(a, 'Check the API')
      await viewMember(frontend, roster)
      await viewMember(failed, roster)
      deliver()
      await send
      expect(useChatStore.getState().sessions[a]?.chatState).toBe('thinking')

      getMemberTranscriptMock.mockClear()
      getMemberTranscriptMock.mockResolvedValueOnce(replyToBackend())
      await vi.advanceTimersByTimeAsync(1_500)
      expect(useChatStore.getState().sessions[a]?.chatState).toBe('idle')
      expect(useChatStore.getState().sessions[a]?.messages.at(-1)).toMatchObject({ content: 'API ready' })
      useTabStore.getState().returnFromTeamMember(a)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(transcriptReadTargets()).toEqual([backend.agentId])
      expect(vi.getTimerCount()).toBe(0)
    })

    it('settles a delivery after closing A without starting a hidden timer', async () => {
      const deliver = holdDelivery()
      const a = await viewMember(backend)
      const store = useTeamStore.getState()
      const send = store.sendMessageToMember(a, 'Check the API')
      useTabStore.getState().returnFromTeamMember(a)
      store.stopMemberPolling()
      getMemberTranscriptMock.mockResolvedValueOnce(replyToBackend())
      deliver()
      await send
      expect(useChatStore.getState().sessions[a]?.messages.at(-1)).toMatchObject({ content: 'API ready' })
      expect(vi.getTimerCount()).toBe(0)
    })

    it('ignores an old delivery while polling the same member in a recreated team', async () => {
      const deliver = holdDelivery()
      const old = await viewMember(backend)
      const store = useTeamStore.getState()
      const send = store.sendMessageToMember(old, 'Check the API')
      store.handleTeamDeleted(team.name, team.leadSessionId, { incarnationId: team.incarnationId })
      const current = await viewMember(backend, { ...team, incarnationId: 'run-2' })
      getMemberTranscriptMock.mockClear()
      deliver()
      await send
      await vi.advanceTimersByTimeAsync(1_500)
      expect(useTabStore.getState().activeTabId).toBe(current)
      expect(useChatStore.getState().sessions[old]).toBeUndefined()
      expect(getMemberTranscriptMock).toHaveBeenCalledTimes(1)
      expect(getMemberTranscriptMock).toHaveBeenCalledWith(
        team.name, backend.agentId, expect.objectContaining({ incarnationId: 'run-2' }),
      )
    })

    function updateBackend(status: TeamMemberStatus['status'], activity: TeamMemberStatus['activity'], lastError: string | null = null) {
      useTeamStore.getState().handleTeamUpdate(team.name, [
        { agentId: backend.agentId, role: backend.role, status, activity, lastError, autoRetry: null },
      ], { incarnationId: team.incarnationId })
    }

    it.each(['before', 'after'])('keeps delivery ownership when a worker fails %s the early echo', async order => {
      const tabId = await viewMember(backend)
      const session = () => useChatStore.getState().sessions[tabId]!
      const first = deferred<{ ok: true }>()
      sendMemberMessageMock.mockReturnValueOnce(first.promise)
      const acceptSecond = holdDelivery()
      const chat = useChatStore.getState()
      chat.sendMessage(tabId, 'Check the API')
      const original = session().messages.at(-1)!
      chat.sendMessage(tabId, 'Check the API')

      const transcript = replyToBackend()
      transcript.messages[0]!.content = '<teammate-message teammate_id="user">Check the API</teammate-message>'
      if (order === 'after') {
        getMemberTranscriptMock.mockResolvedValue(transcript)
        await useTeamStore.getState().refreshMemberSession(tabId)
      }
      updateBackend('error', 'idle', 'Previous turn failed')
      await vi.advanceTimersByTimeAsync(0)
      const afterFailure = session().chatState
      getMemberTranscriptMock.mockResolvedValue(transcript)
      acceptSecond()
      await vi.advanceTimersByTimeAsync(0)
      const pending = session().messages.filter(message => message.type === 'user_text' && message.pending)
      first.reject(new ApiError(503, { error: 'MAILBOX_UNAVAILABLE' }))
      await vi.advanceTimersByTimeAsync(0)
      expect(session().composerDraft?.input).toBe('Check the API')
      expect(session().messages.at(-1)).toMatchObject({ code: 'TEAM_MEMBER_MESSAGE_FAILED' })
      expect(afterFailure).toBe('idle')
      expect(pending).toEqual([original])
      updateBackend('idle', 'idle')
      await vi.advanceTimersByTimeAsync(1_500)
      expect(session().messages.filter(message => message.type === 'user_text')).toMatchObject([{ id: 'echo' }])
      expect(session().chatState).toBe('idle')
      expect(sendMemberMessageMock).toHaveBeenCalledTimes(2)
    })

    it('keeps a delivered prompt busy when a later send is refused', async () => {
      const tabId = await viewMember(backend)
      const session = () => useChatStore.getState().sessions[tabId]!
      const { messages } = replyToBackend()
      getMemberTranscriptMock.mockResolvedValue({ messages: [messages[0]] })
      useChatStore.getState().sendMessage(tabId, 'Check the API')
      await vi.advanceTimersByTimeAsync(0)
      sendMemberMessageMock.mockRejectedValueOnce(new ApiError(503, { error: 'MAILBOX_UNAVAILABLE' }))
      useChatStore.getState().sendMessage(tabId, 'Follow up')
      await vi.advanceTimersByTimeAsync(0)
      updateBackend('idle', 'idle')
      await vi.advanceTimersByTimeAsync(0)
      expect(session().chatState).toBe('thinking')
      expect(session().composerDraft?.input).toBe('Follow up')
      getMemberTranscriptMock.mockResolvedValue({ messages })
      await vi.advanceTimersByTimeAsync(1_500)
      expect(session().chatState).toBe('idle')
      expect(sendMemberMessageMock).toHaveBeenCalledTimes(2)
    })

    it.each(['transcript', 'stream'])('retires an interrupted %s prompt but waits for the message waking the stopped member', async source => {
      const tabId = await viewMember(backend)
      const session = () => useChatStore.getState().sessions[tabId]!
      const chat = useChatStore.getState()
      const prompt = (id: string) => ({
        id, type: 'user', content: '<teammate-message teammate_id="user">' + id + '</teammate-message>',
        timestamp: new Date().toISOString(),
      })
      chat.sendMessage(tabId, 'first')
      const first = prompt('first')
      getMemberTranscriptMock.mockResolvedValue({ messages: [first] })
      await vi.advanceTimersByTimeAsync(0)
      updateBackend('running', 'active')
      await vi.advanceTimersByTimeAsync(0)
      expect(session().messages).toMatchObject([{ id: 'first' }])
      if (source === 'stream') {
        useChatStore.setState({ sessions: {
          [tabId]: { ...session(), agentStreamRevision: 1, chatState: 'tool_executing', activeToolUseId: 'old-tool' },
        } })
      }
      const duringStop = deferred<{ messages: typeof first[] }>()
      getMemberTranscriptMock.mockReturnValueOnce(duringStop.promise)
      updateBackend('idle', 'stopped')
      const stopped = session().chatState

      chat.sendMessage(tabId, 'next')
      duringStop.resolve({ messages: [first] })
      const next = prompt('next')
      getMemberTranscriptMock.mockResolvedValue({ messages: [first, next] })
      await vi.advanceTimersByTimeAsync(0)
      expect(session().chatState).toBe('thinking')
      updateBackend('running', 'active')
      await vi.advanceTimersByTimeAsync(0)
      getMemberTranscriptMock.mockResolvedValue({ messages: [first, next, replyToBackend().messages[1]!] })
      updateBackend('idle', 'idle')
      await vi.advanceTimersByTimeAsync(1_500)
      expect(session().messages).toMatchObject([{ id: 'first' }, { id: 'next' }, { content: 'API ready' }])
      expect(session().chatState).toBe('idle')
      expect(stopped).toBe('idle')
      expect(sendMemberMessageMock).toHaveBeenCalledTimes(2)
    })

    it.each(['refused', 'unknown'])('settles a failed member without polling when an unknown send is followed by %s', async result => {
      const failed: TeamMember = { ...backend, status: 'error', activity: 'idle', lastError: 'Overloaded' }
      const tabId = await viewMember(failed, { ...team, members: [failed] })
      getMemberTranscriptMock.mockClear()
      sendMemberMessageMock.mockRejectedValueOnce(new TypeError('Connection lost'))
        .mockRejectedValueOnce(result === 'refused' ? new ApiError(503, { error: 'MAILBOX_UNAVAILABLE' }) : new TypeError('Offline'))
      const chat = useChatStore.getState()
      chat.sendMessage(tabId, 'first')
      await vi.advanceTimersByTimeAsync(0)
      chat.sendMessage(tabId, 'next')
      await vi.advanceTimersByTimeAsync(0)
      const session = useChatStore.getState().sessions[tabId]!
      expect(session.chatState).toBe('idle')
      expect(session.composerDraft?.input).toBe(result === 'refused' ? 'next' : undefined)
      expect(session.messages.filter(message => message.type === 'user_text').map(message => message.content))
        .toEqual(result === 'refused' ? ['first'] : ['first', 'next'])
      expect(getMemberTranscriptMock).not.toHaveBeenCalled()
      expect(sendMemberMessageMock).toHaveBeenCalledTimes(2)
    })

    it.each(['accepted', 'refused', 'unknown'])('ignores a late %s send on a replacement connection with the same member', async outcome => {
      const tabId = await viewMember(backend)
      const old = deferred<{ ok: true }>()
      sendMemberMessageMock.mockReturnValueOnce(old.promise)
      useChatStore.getState().sendMessage(tabId, 'Check the API')
      endConnection()
      await viewMember(backend)
      const session = () => useChatStore.getState().sessions[tabId]!
      getMemberTranscriptMock.mockClear()
      if (outcome === 'accepted') old.resolve({ ok: true })
      else old.reject(outcome === 'refused' ? new ApiError(503, { error: 'MAILBOX_UNAVAILABLE' }) : new TypeError('Offline'))
      await vi.advanceTimersByTimeAsync(0)
      expect(session().messages).toEqual([])
      expect(session().chatState).toBe('idle')
      expect(session().composerDraft).toBeFalsy()
      expect(getMemberTranscriptMock).not.toHaveBeenCalled()
      getMemberTranscriptMock.mockResolvedValue(replyToBackend())
      useChatStore.getState().sendMessage(tabId, 'Check the API')
      await vi.advanceTimersByTimeAsync(1_500)
      expect(session().messages.filter(message => message.type === 'user_text')).toMatchObject([{ id: 'echo' }])
      expect(session().chatState).toBe('idle')
      expect(sendMemberMessageMock).toHaveBeenCalledTimes(2)
    })

    it('keeps the refused draft while the replacement connection is offline', async () => {
      const tabId = await viewMember(backend)
      sendMemberMessageMock.mockRejectedValueOnce(new ApiError(503, { error: 'MAILBOX_UNAVAILABLE' }))
      useChatStore.getState().sendMessage(tabId, 'Review again')
      await vi.advanceTimersByTimeAsync(0)
      endConnection()
      getMemberTranscriptMock.mockRejectedValueOnce(new TypeError('Offline'))
      await useTeamStore.getState().refreshMemberSession(tabId)
      expect(useChatStore.getState().sessions[tabId]).toMatchObject({
        composerDraft: { input: 'Review again' }, connectionState: 'disconnected', chatState: 'idle',
      })
      await useTeamStore.getState().refreshMemberSession(tabId)
      expect(useChatStore.getState().sessions[tabId]).toMatchObject({
        composerDraft: { input: 'Review again' }, connectionState: 'connected',
      })
      expect(sendMemberMessageMock).toHaveBeenCalledTimes(1)
    })

    it('starts a fresh member read and ignores the previous connection’s late page', async () => {
      const tabId = await viewMember(backend)
      const store = useTeamStore.getState()
      const old = deferred<ReturnType<typeof replyToBackend>>()
      const current = deferred<ReturnType<typeof replyToBackend>>()
      getMemberTranscriptMock.mockClear().mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
      const first = store.ensureMemberSession(tabId)
      endConnection()
      store.openMemberSession(backend, team)
      const second = store.ensureMemberSession(tabId)
      old.resolve(replyToBackend())
      await first
      const staleRows = useChatStore.getState().sessions[tabId]?.messages
      const joined = store.refreshMemberSession(tabId)
      const fresh = replyToBackend()
      fresh.messages[0]!.id = 'fresh'
      current.resolve(fresh)
      await Promise.all([second, joined])
      expect(staleRows).toEqual([])
      expect(getMemberTranscriptMock).toHaveBeenCalledTimes(2)
      expect(useChatStore.getState().sessions[tabId]?.messages[0]?.id).toBe('fresh')
    })

    it.each(['refused', 'accepted'])('reserves an early echo after an uncertain first receipt until the repeat is %s', async outcome => {
      const tabId = await viewMember(backend)
      const first = deferred<{ ok: true }>()
      const second = deferred<{ ok: true }>()
      sendMemberMessageMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      const session = () => useChatStore.getState().sessions[tabId]!
      const chat = useChatStore.getState()
      chat.sendMessage(tabId, 'Check the API')
      const original = session().messages.at(-1)!
      chat.sendMessage(tabId, 'Check the API')
      const repeat = session().messages.at(-1)!
      const transcript = replyToBackend()
      transcript.messages[0]!.content = '<teammate-message teammate_id="user">Check the API</teammate-message>'
      const tail = { memberSessionId: backend.sessionId, signature: 'sig', cursor: 'tail', afterOrdinal: 1 }
      getMemberTranscriptMock.mockResolvedValueOnce({ ...tail, ...transcript })
        .mockResolvedValue({ ...tail, messages: [] })
      const store = useTeamStore.getState()
      await store.refreshMemberSession(tabId)

      first.reject(new ApiError(503, { error: 'UPSTREAM_TIMEOUT' }))
      await vi.advanceTimersByTimeAsync(0)
      await store.refreshMemberSession(tabId)
      const inFlight = session()
      if (outcome === 'refused') second.reject(new ApiError(503, { error: 'MAILBOX_UNAVAILABLE' }))
      else second.resolve({ ok: true })
      await vi.advanceTimersByTimeAsync(0)

      expect(inFlight.messages).toContainEqual(repeat)
      expect(inFlight.chatState).toBe('thinking')
      if (outcome === 'refused') {
        expect(session().composerDraft?.input).toBe('Check the API')
        expect(session().messages.at(-1)).toMatchObject({ type: 'error', code: 'TEAM_MEMBER_MESSAGE_FAILED' })
      } else {
        expect(session().composerDraft).toBeUndefined()
      }
      await store.refreshMemberSession(tabId)
      expect(session().messages.filter(message => message.type === 'user_text').map(message => message.id))
        .toEqual(outcome === 'refused' ? ['echo'] : ['echo', original.id])
      expect(session().chatState).toBe('idle')
      expect(sendMemberMessageMock).toHaveBeenCalledTimes(2)
    })

    it('keeps a refusal addressable when the same poll can already settle the uncertain repeat', async () => {
      const tabId = await viewMember(backend)
      const first = deferred<{ ok: true }>()
      const second = deferred<{ ok: true }>()
      sendMemberMessageMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      const chat = useChatStore.getState()
      chat.sendMessage(tabId, 'Check the API')
      chat.sendMessage(tabId, 'Check the API')
      const transcript = replyToBackend()
      transcript.messages[0]!.content = '<teammate-message teammate_id="user">Check the API</teammate-message>'
      getMemberTranscriptMock.mockResolvedValue(transcript)
      const store = useTeamStore.getState()
      await store.refreshMemberSession(tabId)
      second.reject(new Error('Connection lost'))
      await vi.advanceTimersByTimeAsync(0)

      first.reject(new ApiError(503, { error: 'MAILBOX_UNAVAILABLE' }))
      await store.refreshMemberSession(tabId)
      await vi.advanceTimersByTimeAsync(0)
      const session = useChatStore.getState().sessions[tabId]!
      expect(session.composerDraft?.input).toBe('Check the API')
      expect(session.messages.filter(message => message.type === 'user_text')).toMatchObject([{ id: 'echo' }])
      expect(sendMemberMessageMock).toHaveBeenCalledTimes(2)
    })

    it('uses a late mailbox echo that predates the accepted repeat only for the earlier uncertain send', async () => {
      const tabId = await viewMember(backend)
      const chat = useChatStore.getState()
      const session = () => useChatStore.getState().sessions[tabId]!
      sendMemberMessageMock.mockRejectedValueOnce(new ApiError(503, { error: 'UPSTREAM_TIMEOUT' }))
      chat.sendMessage(tabId, 'Check the API')
      await vi.advanceTimersByTimeAsync(0)
      const transcript = replyToBackend()
      transcript.messages[0]!.content = '<teammate-message teammate_id="user">Check the API</teammate-message>'
      getMemberTranscriptMock.mockResolvedValue(transcript)
      vi.setSystemTime(Date.now() + 1_000)
      chat.sendMessage(tabId, 'Check the API')
      const repeat = session().messages.at(-1)!
      await vi.advanceTimersByTimeAsync(0)

      expect(session().messages.filter(message => message.type === 'user_text' && message.pending)).toEqual([repeat])
      expect(session().chatState).toBe('thinking')
      expect(sendMemberMessageMock).toHaveBeenCalledTimes(2)
    })

    it('settles an accepted echo already seen on the tail while an older page owns the refresh', async () => {
      const page = { nextCursor: 'older', hasMore: true, historyComplete: false, omittedOversizedEntries: 0 }
      const tail = { memberSessionId: backend.sessionId, signature: 'paged:1', cursor: 'tail', afterOrdinal: -1, page }
      getMemberTranscriptMock.mockResolvedValueOnce({ ...tail, messages: [] })
      const tabId = await viewMember(backend)
      const first = deferred<{ ok: true }>()
      sendMemberMessageMock.mockReturnValueOnce(first.promise)
      const acceptSecond = holdDelivery()
      const chat = useChatStore.getState()
      chat.sendMessage(tabId, 'Check the API')
      const original = useChatStore.getState().sessions[tabId]!.messages.at(-1)!
      chat.sendMessage(tabId, 'Check the API')
      const store = useTeamStore.getState()
      getMemberTranscriptMock.mockResolvedValueOnce({ ...tail, ...replyToBackend() })
      await store.refreshMemberSession(tabId)

      const previous = { ...tail, cursor: '', messages: [], page: { ...page, nextCursor: null, hasMore: false } }
      const older = deferred<typeof previous>()
      getMemberTranscriptMock.mockReturnValueOnce(older.promise)
      const loading = chat.loadOlderHistory(tabId)
      await Promise.resolve()
      acceptSecond()
      await vi.advanceTimersByTimeAsync(0)
      store.handleTeamUpdate(team.name, [
        { agentId: backend.agentId, role: backend.role, status: 'idle' },
      ], { incarnationId: team.incarnationId })
      older.resolve(previous)
      await loading
      const session = useChatStore.getState().sessions[tabId]!
      first.reject(new ApiError(503, { error: 'MAILBOX_UNAVAILABLE' }))
      await vi.advanceTimersByTimeAsync(0)
      expect(getMemberTranscriptMock.mock.calls.at(-1)?.[2]).toMatchObject({ olderCursor: 'older' })
      expect(session.messages.filter(message => message.type === 'user_text' && message.pending)).toEqual([original])
      expect(useChatStore.getState().sessions[tabId]!.composerDraft?.input).toBe('Check the API')
      expect(sendMemberMessageMock).toHaveBeenCalledTimes(2)
    })

    it('does not spend a previous /compact from an older page on the current delivery', async () => {
      const page = { nextCursor: 'older', hasMore: true, historyComplete: false, omittedOversizedEntries: 0 }
      const stamp = new Date(Date.now() - 30_000).toISOString()
      getMemberTranscriptMock.mockResolvedValueOnce({
        memberSessionId: backend.sessionId, signature: 'paged:1', cursor: 'tail', afterOrdinal: -1, page,
        messages: [{ id: 'tail', type: 'assistant', content: 'Earlier reply', timestamp: new Date(Date.now() - 10_000).toISOString() }],
      }).mockResolvedValueOnce({
        memberSessionId: backend.sessionId, signature: 'paged:1', cursor: '', afterOrdinal: -1,
        page: { ...page, nextCursor: null, hasMore: false, historyComplete: true },
        messages: [{
          id: 'earlier', type: 'user', timestamp: stamp,
          content: '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>',
        }],
      })
      const tabId = await viewMember(backend)
      const delivery = deferred<{ ok: true }>()
      sendMemberMessageMock.mockReturnValueOnce(delivery.promise)
      useChatStore.getState().sendMessage(tabId, '/compact')
      await useChatStore.getState().loadOlderHistory(tabId)
      const afterPaging = useChatStore.getState().sessions[tabId]!

      getMemberTranscriptMock.mockResolvedValueOnce({
        memberSessionId: backend.sessionId, signature: 'paged:1', cursor: 'tail', afterOrdinal: -1, messages: [],
      })
      await useTeamStore.getState().refreshMemberSession(tabId)
      const afterTail = useChatStore.getState().sessions[tabId]!
      delivery.reject(new ApiError(503, { error: 'MAILBOX_UNAVAILABLE' }))
      await vi.advanceTimersByTimeAsync(0)
      const session = useChatStore.getState().sessions[tabId]!
      expect(getMemberTranscriptMock.mock.calls.at(-2)?.[2]).toMatchObject({ olderCursor: 'older' })
      expect(getMemberTranscriptMock.mock.calls.at(-1)?.[2]).toMatchObject({ cursor: 'tail' })
      expect(session.composerDraft?.input).toBe('/compact')
      expect(afterPaging.messages.at(-1)).toMatchObject({ type: 'user_text', content: '/compact', pending: true })
      expect(afterPaging.chatState).toBe('thinking')
      expect(afterTail.chatState).toBe('thinking')
      expect(session.messages).toMatchObject([
        { id: 'earlier', content: '/compact' }, { id: 'tail' }, { type: 'error', code: 'TEAM_MEMBER_MESSAGE_FAILED' },
      ])
      expect(sendMemberMessageMock).toHaveBeenCalledOnce()
    })

    it.each(['delivery', 'poll', 'stream'])('settles only the accepted repeat when its echo arrives via %s before the first refusal', async via => {
      const first = deferred<{ ok: true }>()
      sendMemberMessageMock.mockReturnValueOnce(first.promise)
      const acceptSecond = holdDelivery()
      const tabId = await viewMember(backend)
      const session = () => useChatStore.getState().sessions[tabId]!
      const chat = useChatStore.getState()
      chat.sendMessage(tabId, 'Check the API')
      const original = session().messages.at(-1)!
      chat.sendMessage(tabId, 'Check the API')

      if (via === 'stream') {
        useChatStore.setState({ sessions: {
          [tabId]: { ...session(), agentStreamRevision: 1, chatState: 'thinking', streamingText: 'Still working' },
        } })
      }
      const transcript = replyToBackend()
      if (via !== 'delivery') {
        transcript.messages[0]!.content = '<teammate-message teammate_id="user">Check the API</teammate-message>'
      }
      getMemberTranscriptMock.mockResolvedValue(transcript)
      if (via === 'poll') await useTeamStore.getState().refreshMemberSession(tabId)
      acceptSecond()
      await vi.advanceTimersByTimeAsync(0)
      expect(session().messages.some(message => message.id === 'echo')).toBe(true)
      if (via === 'stream') expect(session().streamingText).toBe('Still working')
      expect(session().messages.filter(message => message.type === 'user_text' && message.pending)).toEqual([original])

      first.reject(new ApiError(503, { error: 'MAILBOX_UNAVAILABLE' }))
      await vi.advanceTimersByTimeAsync(0)
      expect(session().messages.at(-1)).toMatchObject({ type: 'error', code: 'TEAM_MEMBER_MESSAGE_FAILED' })
      expect(session().messages.filter(message => message.type === 'user_text')).toMatchObject([{ id: 'echo' }])
      await vi.advanceTimersByTimeAsync(1_500)
      expect(session().composerDraft?.input).toBe('Check the API')
      expect(session().messages).toMatchObject([
        { id: 'echo', type: 'user_text', content: 'Check the API' },
        { type: 'assistant_text', content: 'API ready' },
      ])
      expect(session().messages.some(message => message.type === 'user_text' && message.pending)).toBe(false)
      expect(session().chatState).toBe('idle')
      expect(sendMemberMessageMock).toHaveBeenCalledTimes(2)
    })

    it.each(['separate', 'batched'])('settles both identical sends when %s echoes precede both receipts', async mode => {
      const tabId = await viewMember(backend)
      const acceptFirst = holdDelivery()
      const acceptSecond = holdDelivery()
      const chat = useChatStore.getState()
      chat.sendMessage(tabId, 'Check the API')
      chat.sendMessage(tabId, 'Check the API')
      const { messages } = replyToBackend()
      if (mode === 'batched') {
        const envelope = '<teammate-message teammate_id="user">Check the API</teammate-message>'
        messages[0]!.content = [envelope, envelope].join('\n\n')
      } else {
        messages.push(...messages.map(row => ({ ...row, id: row.id + '-2' })))
      }
      getMemberTranscriptMock.mockResolvedValue({ messages })
      await useTeamStore.getState().refreshMemberSession(tabId)
      acceptSecond()
      await vi.advanceTimersByTimeAsync(0)
      acceptFirst()
      await vi.advanceTimersByTimeAsync(1_500)
      const session = useChatStore.getState().sessions[tabId]!
      expect(session.messages.filter(message => message.type === 'user_text').map(message => message.id))
        .toEqual(mode === 'batched' ? ['echo'] : ['echo', 'echo-2'])
      expect(session.chatState).toBe('idle')
      expect(sendMemberMessageMock).toHaveBeenCalledTimes(2)
    })

    it('spends one echo only once when a previous identical delivery timed out', async () => {
      const tabId = await viewMember(backend)
      sendMemberMessageMock.mockRejectedValueOnce(new ApiError(503, { error: 'UPSTREAM_TIMEOUT' }))
      useChatStore.getState().sendMessage(tabId, 'Check the API')
      await vi.advanceTimersByTimeAsync(0)
      getMemberTranscriptMock.mockResolvedValue(replyToBackend())
      useChatStore.getState().sendMessage(tabId, 'Check the API')
      await vi.advanceTimersByTimeAsync(1_500)

      const messages = useChatStore.getState().sessions[tabId]!.messages
      expect(messages.filter(message => message.type === 'user_text' && message.pending)).toHaveLength(1)
      expect(sendMemberMessageMock).toHaveBeenCalledTimes(2)
    })

    it('does not replay an uncertain delivery when switching members', async () => {
      const delivery = deferred<{ ok: true }>()
      sendMemberMessageMock.mockReturnValueOnce(delivery.promise)
      const a = await viewMember(backend)
      useChatStore.getState().sendMessage(a, 'Check the API')
      const b = await viewMember(frontend)
      delivery.reject(new Error('Connection lost'))
      await vi.advanceTimersByTimeAsync(3_000)
      expect(useChatStore.getState().sessions[a]?.messages.at(-1)).toMatchObject({
        type: 'error', code: 'TEAM_MEMBER_MESSAGE_FAILED',
      })
      expect(useTabStore.getState().activeTabId).toBe(b)
      expect(sendMemberMessageMock).toHaveBeenCalledTimes(1)
    })
  })

  it('opens an archived member once with lead identity and does not start live polling', async () => {
    vi.useFakeTimers()
    getMemberTranscriptMock.mockResolvedValue({
      messages: [{
        id: 'archived-tool-call',
        type: 'assistant',
        content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'bun test' } }],
        timestamp: '2026-08-08T00:00:00.000Z',
      }],
      signature: 'archive-signature',
      cursor: 'archive-cursor',
      afterOrdinal: 0,
    })
    const member = {
      agentId: 'reviewer@archived-team',
      name: 'reviewer',
      role: 'security-reviewer',
      status: 'completed' as const,
    }
    useTeamStore.setState({
      activeTeam: {
        name: 'archived-team',
        leadAgentId: 'team-lead@archived-team',
        leadSessionId: 'archived-lead-session',
        members: [member],
      },
    })

    useTeamStore.getState().openMemberSession(member)
    await useTeamStore.getState().ensureMemberSession('team-member:reviewer@archived-team')

    expect(getMemberTranscriptMock).toHaveBeenCalledWith(
      'archived-team',
      'reviewer@archived-team',
      { leadSessionId: 'archived-lead-session' },
    )
    await vi.advanceTimersByTimeAsync(2_000)
    expect(getMemberTranscriptMock).toHaveBeenCalledTimes(1)
    useTabStore.getState().closeTab('team-member:reviewer@archived-team')
  })

  it('keeps concurrent direct turns active until every durable reply arrives', async () => {
    const firstDelivery = deferred<{ ok: true }>()
    const secondDelivery = deferred<{ ok: true }>()
    const timestamp = new Date().toISOString()
    sendMemberMessageMock
      .mockReturnValueOnce(firstDelivery.promise)
      .mockReturnValueOnce(secondDelivery.promise)
    getWorkbenchMock.mockResolvedValue(workbench('v1', 'completed'))
    getMemberTranscriptMock
      .mockResolvedValueOnce({
        messages: [],
        signature: 'signature-0',
        cursor: 'cursor-0',
        afterOrdinal: 0,
      })
      .mockResolvedValueOnce({
        messages: [
          { id: 'first-echo', type: 'user', content: 'Repeat follow-up', timestamp },
          {
            id: 'first-reply',
            type: 'assistant',
            content: [{ type: 'text', text: 'First reply' }],
            timestamp,
          },
        ],
        signature: 'signature-1',
        cursor: 'cursor-1',
        afterOrdinal: 2,
      })
      .mockResolvedValueOnce({
        messages: [{ id: 'second-echo', type: 'user', content: 'Repeat follow-up', timestamp }],
        signature: 'signature-2',
        cursor: 'cursor-2',
        afterOrdinal: 3,
      })
      .mockResolvedValueOnce({
        messages: [{
          id: 'second-reply',
          type: 'assistant',
          content: [{ type: 'text', text: 'Second reply' }],
          timestamp,
        }],
        signature: 'signature-3',
        cursor: 'cursor-3',
        afterOrdinal: 4,
      })

    await useTeamStore.getState().fetchWorkbench('team-workbench')
    const sessionId = 'team-member:worker@team-workbench'
    await useTeamStore.getState().refreshMemberSession(sessionId)

    useChatStore.getState().sendMessage(sessionId, 'Repeat follow-up')
    useChatStore.getState().sendMessage(sessionId, 'Repeat follow-up')
    expect(useChatStore.getState().sessions[sessionId]?.chatState).toBe('thinking')

    firstDelivery.resolve({ ok: true })
    await vi.waitFor(() => {
      expect(
        useChatStore.getState().sessions[sessionId]?.messages
          .some((message) => message.type === 'assistant_text' && message.content === 'First reply'),
      ).toBe(true)
    })
    expect(useChatStore.getState().sessions[sessionId]?.chatState).toBe('thinking')
    expect(
      useChatStore.getState().sessions[sessionId]?.messages
        .filter((message) => message.type === 'user_text' && message.content === 'Repeat follow-up'),
    ).toHaveLength(2)
    expect(
      useChatStore.getState().sessions[sessionId]?.messages
        .filter((message) => message.type === 'user_text' && message.pending === true),
    ).toHaveLength(1)

    secondDelivery.resolve({ ok: true })
    await vi.waitFor(() => {
      expect(
        useChatStore.getState().sessions[sessionId]?.messages
          .some((message) => message.id === 'second-echo'),
      ).toBe(true)
    })
    useTeamStore.getState().stopMemberPolling()
    expect(useChatStore.getState().sessions[sessionId]?.chatState).toBe('thinking')

    await useTeamStore.getState().refreshMemberSession(sessionId)
    expect(useChatStore.getState().sessions[sessionId]?.chatState).toBe('idle')
    expect(sendMemberMessageMock.mock.calls).toEqual([
      ['team-workbench', 'worker@team-workbench', 'Repeat follow-up'],
      ['team-workbench', 'worker@team-workbench', 'Repeat follow-up'],
    ])
    expect(
      useChatStore.getState().sessions[sessionId]?.messages
        .filter((message) => message.type === 'assistant_text')
        .map((message) => message.content),
    ).toEqual(['First reply', 'Second reply'])
  })

  it('does not restart a deleted member session after an in-flight delivery resolves', async () => {
    vi.useFakeTimers()
    const delivery = deferred<{ ok: true }>()
    sendMemberMessageMock.mockReturnValue(delivery.promise)
    getWorkbenchMock.mockResolvedValue(workbench('v1', 'in_progress'))
    getMemberTranscriptMock.mockResolvedValue({ messages: [] })

    await useTeamStore.getState().fetchWorkbench('team-workbench')
    const sessionId = 'team-member:worker@team-workbench'
    await useTeamStore.getState().refreshMemberSession(sessionId)
    const send = useTeamStore.getState().sendMessageToMember(sessionId, 'Final check')

    useTeamStore.getState().handleTeamDeleted('team-workbench')
    delivery.resolve({ ok: true })
    await send
    await vi.advanceTimersByTimeAsync(1_500)

    expect(getMemberTranscriptMock).toHaveBeenCalledTimes(1)
    expect(useChatStore.getState().sessions[sessionId]).toBeUndefined()
  })

  it('projects an incremental member transcript into that member background activity', async () => {
    getMemberTranscriptMock
      .mockResolvedValueOnce({
        messages: [
          {
            id: 'member-shell-use',
            type: 'assistant',
            content: [{
              type: 'tool_use',
              id: 'member-shell-tool',
              name: 'Bash',
              input: {
                command: 'bun run test',
                description: 'Run member tests',
                run_in_background: true,
              },
            }],
            timestamp: '2026-08-08T00:00:00.000Z',
          },
          {
            id: 'member-shell-result',
            type: 'tool_result',
            content: [{
              type: 'tool_result',
              tool_use_id: 'member-shell-tool',
              content: 'Command running in background with ID: member-shell-task. Output is being written to: /tmp/member-shell-task.output',
            }],
            timestamp: '2026-08-08T00:00:01.000Z',
          },
        ],
        signature: 'member-signature-1',
        cursor: 'member-cursor-1',
        afterOrdinal: 1,
      })
      .mockResolvedValueOnce({
        messages: [],
        taskNotifications: [{
          taskId: 'member-shell-task',
          toolUseId: 'member-shell-tool',
          status: 'completed',
          summary: 'Member tests passed',
          timestamp: '2026-08-08T00:00:02.000Z',
        }],
        signature: 'member-signature-2',
        cursor: 'member-cursor-2',
        afterOrdinal: 2,
      })
    useTeamStore.setState({
      activeTeam: {
        name: 'member-activity-team',
        members: [{
          agentId: 'worker@member-activity-team',
          role: 'worker',
          status: 'running',
        }],
      },
    })
    const sessionId = 'team-member:worker@member-activity-team'

    await useTeamStore.getState().refreshMemberSession(sessionId)
    expect(
      useChatStore.getState().sessions[sessionId]?.backgroundAgentTasks?.['member-shell-task'],
    ).toMatchObject({
      status: 'running',
      description: 'Run member tests',
      taskType: 'local_bash',
    })

    await useTeamStore.getState().refreshMemberSession(sessionId)

    const session = useChatStore.getState().sessions[sessionId]
    expect(session?.agentTaskNotifications['member-shell-tool']).toMatchObject({
      taskId: 'member-shell-task',
      status: 'completed',
    })
    expect(session?.backgroundAgentTasks?.['member-shell-task']).toMatchObject({
      taskId: 'member-shell-task',
      toolUseId: 'member-shell-tool',
      status: 'completed',
      description: 'Run member tests',
      taskType: 'local_bash',
      summary: 'Member tests passed',
      startedAt: Date.parse('2026-08-08T00:00:00.000Z'),
      updatedAt: Date.parse('2026-08-08T00:00:02.000Z'),
    })
  })

  it('does not let a stale transcript poll roll back live owner progress', async () => {
    const stalePoll = deferred<any>()
    getMemberTranscriptMock
      .mockResolvedValueOnce({
        messages: [],
        signature: 'initial-signature',
        cursor: 'initial-cursor',
        afterOrdinal: -1,
      })
      .mockReturnValueOnce(stalePoll.promise)
    const member = {
      agentId: 'worker@freshness-team',
      name: 'worker',
      role: 'worker',
      status: 'running' as const,
    }
    const team = {
      name: 'freshness-team',
      leadSessionId: 'freshness-lead',
      incarnationId: 'freshness-incarnation',
      createdAt: '2026-08-10T00:00:00.000Z',
      members: [member],
    }
    const sessionId = memberSessionId(member.agentId, team.incarnationId)
    useTeamStore.setState({
      activeTeam: team,
      memberTeamBySession: { [sessionId]: team },
    })
    await useTeamStore.getState().refreshMemberSession(sessionId)
    const unregister = registerAgentRunSession(
      team.leadSessionId,
      sessionId,
      [member.agentId],
    )

    try {
      const pendingPoll = useTeamStore.getState().refreshMemberSession(sessionId)
      useChatStore.getState().handleServerMessage(team.leadSessionId, {
        type: 'system_notification',
        subtype: 'task_started',
        data: {
          task_id: 'live-task',
          tool_use_id: 'live-tool',
          owner_agent_id: member.agentId,
          task_type: 'local_agent',
          description: 'Live nested task',
        },
      })
      expect(
        useChatStore.getState().sessions[sessionId]?.backgroundAgentTasks?.['live-task'],
      ).toMatchObject({ status: 'running' })

      stalePoll.resolve({
        messages: [],
        taskNotifications: [{
          taskId: 'live-task',
          toolUseId: 'live-tool',
          status: 'completed',
          summary: 'stale completion',
          timestamp: '2026-08-09T00:00:00.000Z',
        }],
        signature: 'stale-signature',
        cursor: 'stale-cursor',
        afterOrdinal: 0,
      })
      await pendingPoll

      expect(
        useChatStore.getState().sessions[sessionId]?.backgroundAgentTasks?.['live-task'],
      ).toMatchObject({
        status: 'running',
        description: 'Live nested task',
      })
      expect(
        useChatStore.getState().sessions[sessionId]?.agentTaskNotifications['live-tool'],
      ).toBeUndefined()
    } finally {
      unregister()
    }
  })

  it('keeps a settled live member turn when an older terminal poll resolves', async () => {
    const staleTerminalPoll = deferred<any>()
    getMemberTranscriptMock
      .mockResolvedValueOnce({ messages: [] })
      .mockReturnValueOnce(staleTerminalPoll.promise)
      .mockResolvedValueOnce({
        messages: [{
          id: 'durable-live-answer',
          type: 'assistant',
          content: [{ type: 'text', text: 'Durable teammate answer' }],
          timestamp: '2026-08-10T00:00:02.000Z',
        }],
      })
    const member = {
      agentId: 'worker@terminal-race-team',
      name: 'worker',
      role: 'worker',
      status: 'running' as const,
    }
    const team = {
      name: 'terminal-race-team',
      leadSessionId: 'terminal-race-lead',
      incarnationId: 'terminal-race-incarnation',
      createdAt: '2026-08-10T00:00:00.000Z',
      members: [member],
    }
    const sessionId = memberSessionId(member.agentId, team.incarnationId)
    useTeamStore.setState({
      activeTeam: team,
      memberTeamBySession: { [sessionId]: team },
    })
    await useTeamStore.getState().refreshMemberSession(sessionId)
    const unregister = registerAgentRunSession(
      team.leadSessionId,
      sessionId,
      [member.agentId],
    )

    try {
      const pendingPoll = useTeamStore.getState().refreshMemberSession(sessionId)
      const send = (event: Extract<import('../types/chat').ServerMessage, { type: 'agent_run_event' }>['event']) => {
        useChatStore.getState().handleServerMessage(team.leadSessionId, {
          type: 'agent_run_event',
          runAgentId: 'terminal-race-worker-run',
          streamId: 'terminal-race-stream',
          targetAgentId: member.agentId,
          event,
        })
      }
      send({ type: 'content_start', blockType: 'text' })
      send({ type: 'content_delta', text: 'Live teammate answer' })
      send({ type: 'status', state: 'idle' })

      const completedTeam = {
        ...team,
        members: [{ ...member, status: 'completed' as const }],
      }
      useTeamStore.setState({
        activeTeam: completedTeam,
        memberTeamBySession: { [sessionId]: completedTeam },
      })
      staleTerminalPoll.resolve({ messages: [] })
      await pendingPoll

      expect(useChatStore.getState().sessions[sessionId]?.messages).toEqual([
        expect.objectContaining({ content: 'Live teammate answer' }),
      ])
      expect(useChatStore.getState().sessions[sessionId]?.agentStreamRevision).toBe(2)

      await useTeamStore.getState().refreshMemberSession(sessionId)
      expect(useChatStore.getState().sessions[sessionId]?.messages).toEqual([
        expect.objectContaining({ content: 'Durable teammate answer' }),
      ])
      expect(useChatStore.getState().sessions[sessionId]?.agentStreamRevision).toBe(0)
    } finally {
      unregister()
    }
  })

  it('backfills durable member history ahead of an active live stream and converges without duplicates', async () => {
    const initialTranscript = deferred<any>()
    const now = new Date().toISOString()
    getMemberTranscriptMock
      .mockReturnValueOnce(initialTranscript.promise)
      .mockResolvedValueOnce({
        messages: [
          {
            id: 'durable-tool-result',
            type: 'tool_result',
            content: [{
              type: 'tool_result',
              tool_use_id: 'durable-fragment/Read:0',
              original_tool_use_id: 'Read:0',
              content: 'file body',
            }],
            timestamp: now,
          },
          {
            id: 'durable-final-answer',
            type: 'assistant',
            content: [{ type: 'text', text: 'Done.' }],
            timestamp: now,
          },
        ],
        signature: 'terminal-signature',
        cursor: 'terminal-cursor',
        afterOrdinal: 3,
      })
    const member = {
      agentId: 'worker@live-transcript-team',
      name: 'worker',
      role: 'worker',
      status: 'running' as const,
      activity: 'active' as const,
    }
    const team = {
      name: 'live-transcript-team',
      leadSessionId: 'live-transcript-lead',
      incarnationId: 'live-transcript-incarnation',
      createdAt: '2026-08-10T00:00:00.000Z',
      members: [member],
    }
    const sessionId = memberSessionId(member.agentId, team.incarnationId)
    useTeamStore.setState({
      activeTeam: team,
      memberTeamBySession: { [sessionId]: team },
    })
    const pendingInitialRead = useTeamStore.getState().refreshMemberSession(sessionId)
    const unregister = registerAgentRunSession(
      team.leadSessionId,
      sessionId,
      [member.agentId],
      { streamEventIdPrefix: 'runAgentId' },
    )

    const send = (event: Extract<import('../types/chat').ServerMessage, { type: 'agent_run_event' }>['event']) => {
      useChatStore.getState().handleServerMessage(team.leadSessionId, {
        type: 'agent_run_event',
        runAgentId: 'live-fragment',
        streamId: 'live-transcript-stream',
        targetAgentId: member.agentId,
        event,
      })
    }

    try {
      send({ type: 'thinking', text: 'Working through the request', complete: true })
      send({ type: 'content_start', blockType: 'text' })
      send({ type: 'content_delta', text: 'Live preface' })
      send({
        type: 'content_start',
        blockType: 'tool_use',
        toolName: 'Read',
        toolUseId: 'Read:0',
      })
      useChatStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          [sessionId]: {
            ...state.sessions[sessionId]!,
            streamingText: 'Live preface — unpersisted live tail',
            streamingToolInput: '{"file_path":',
          },
        },
      }))

      initialTranscript.resolve({
        messages: [
          {
            id: 'captain-initial-prompt',
            type: 'user',
            content: '<teammate-message teammate_id="team-lead" color="blue">Implement the API</teammate-message>',
            timestamp: now,
          },
          {
            id: 'durable-active-turn',
            type: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Working through the request' },
              { type: 'text', text: 'Live preface' },
              {
                type: 'tool_use',
                id: 'durable-fragment/Read:0',
                original_tool_use_id: 'Read:0',
                name: 'Read',
                input: { file_path: '/tmp/input.ts' },
              },
            ],
            timestamp: now,
          },
        ],
        signature: 'active-signature',
        cursor: 'active-cursor',
        afterOrdinal: 1,
      })
      await pendingInitialRead

      const activeSession = useChatStore.getState().sessions[sessionId]!
      expect(activeSession.messages.map(message => message.type)).toEqual([
        'user_text',
        'thinking',
        'assistant_text',
        'tool_use',
      ])
      expect(activeSession.messages[0]).toMatchObject({
        content: 'Implement the API',
        teammateFrom: 'team-lead',
      })
      expect(activeSession.messages.filter(message => message.type === 'tool_use')).toEqual([
        expect.objectContaining({
          toolUseId: 'live-fragment/Read:0',
          isPending: true,
        }),
      ])
      expect(activeSession.messages.filter(message => message.type === 'thinking')).toHaveLength(1)
      expect(activeSession.messages.filter(message => message.type === 'assistant_text')).toHaveLength(1)
      expect(activeSession.chatState).toBe('tool_executing')
      expect(activeSession.agentStreamRevision).toBe(1)
      expect(activeSession.activeToolUseId).toBe('live-fragment/Read:0')
      expect(activeSession.streamingText).toBe(' — unpersisted live tail')
      expect(activeSession.streamingToolInput).toBe('{"file_path":')

      send({
        type: 'tool_use_complete',
        toolName: 'Read',
        toolUseId: 'Read:0',
        input: { file_path: '/tmp/input.ts' },
      })
      send({
        type: 'tool_result',
        toolUseId: 'Read:0',
        content: 'file body',
        isError: false,
      })
      send({ type: 'status', state: 'idle' })
      const completedTeam = {
        ...team,
        members: [{ ...member, status: 'completed' as const, activity: 'exited' as const }],
      }
      useTeamStore.setState({
        activeTeam: completedTeam,
        memberTeamBySession: { [sessionId]: completedTeam },
      })

      await useTeamStore.getState().refreshMemberSession(sessionId)

      const settledSession = useChatStore.getState().sessions[sessionId]!
      expect(settledSession.messages[0]).toMatchObject({
        type: 'user_text',
        content: 'Implement the API',
      })
      expect(settledSession.messages.filter(message => message.type === 'tool_use')).toHaveLength(1)
      expect(settledSession.messages.filter(message => message.type === 'tool_result')).toHaveLength(1)
      expect(settledSession.messages.filter(message => (
        message.type === 'assistant_text' && message.content === 'Live preface'
      ))).toHaveLength(1)
      expect(settledSession.messages.filter(message => (
        message.type === 'assistant_text' && message.content === 'Done.'
      ))).toHaveLength(1)
      expect(settledSession.chatState).toBe('idle')
      expect(settledSession.agentStreamRevision).toBe(0)
    } finally {
      unregister()
    }
  })

  it('joins physical-owner live activity with its fragment-scoped transcript identity', async () => {
    getMemberTranscriptMock
      .mockResolvedValueOnce({
        messages: [],
        ownerAgentIds: ['physical-fragment'],
        signature: 'initial-signature',
        cursor: 'initial-cursor',
        afterOrdinal: -1,
      })
      .mockResolvedValueOnce({
        messages: [],
        ownerAgentIds: ['physical-fragment'],
        taskNotifications: [{
          taskId: 'physical-fragment/reused-task',
          toolUseId: 'physical-fragment/reused-tool',
          status: 'completed',
          summary: 'durable completion',
          timestamp: '2026-08-10T00:00:02.000Z',
        }],
        signature: 'completed-signature',
        cursor: 'completed-cursor',
        afterOrdinal: 0,
      })
    const member = {
      agentId: 'worker@scoped-team',
      name: 'worker',
      role: 'worker',
      status: 'running' as const,
    }
    const team = {
      name: 'scoped-team',
      leadSessionId: 'scoped-lead',
      incarnationId: 'scoped-incarnation',
      createdAt: '2026-08-10T00:00:00.000Z',
      members: [member],
    }
    const sessionId = memberSessionId(member.agentId, team.incarnationId)
    useTeamStore.setState({
      activeTeam: team,
      memberTeamBySession: { [sessionId]: team },
    })
    await useTeamStore.getState().refreshMemberSession(sessionId)
    const unregister = registerAgentRunSession(
      team.leadSessionId,
      sessionId,
      ['physical-fragment'],
      { eventIdPrefix: 'physical-fragment' },
    )

    try {
      useChatStore.getState().handleServerMessage(team.leadSessionId, {
        type: 'system_notification',
        subtype: 'task_started',
        data: {
          task_id: 'reused-task',
          tool_use_id: 'reused-tool',
          owner_agent_id: 'physical-fragment',
          task_type: 'local_agent',
          description: 'Live physical task',
        },
      })
      expect(Object.keys(
        useChatStore.getState().sessions[sessionId]?.backgroundAgentTasks ?? {},
      )).toEqual(['physical-fragment/reused-task'])

      await useTeamStore.getState().refreshMemberSession(sessionId)

      const session = useChatStore.getState().sessions[sessionId]
      expect(Object.keys(session?.backgroundAgentTasks ?? {})).toEqual([
        'physical-fragment/reused-task',
      ])
      expect(session?.backgroundAgentTasks?.['physical-fragment/reused-task']).toMatchObject({
        taskId: 'physical-fragment/reused-task',
        toolUseId: 'physical-fragment/reused-tool',
        status: 'completed',
        summary: 'durable completion',
      })
      expect(Object.keys(session?.agentTaskNotifications ?? {})).toEqual([
        'physical-fragment/reused-tool',
      ])
    } finally {
      unregister()
    }
  })

  it('routes team updates to the matching member session instead of the active team', async () => {
    getMemberTranscriptMock.mockResolvedValue({ messages: [] })
    const memberSession = 'team-member:worker@team-a'
    const teamA = {
      name: 'team-a',
      leadSessionId: 'lead-a',
      members: [{
        agentId: 'worker@team-a',
        name: 'worker-a',
        role: 'worker',
        status: 'running' as const,
      }],
    }
    const teamB = {
      name: 'team-b',
      leadSessionId: 'lead-b',
      members: [{
        agentId: 'worker@team-b',
        name: 'worker-b',
        role: 'worker',
        status: 'running' as const,
      }],
    }
    useTeamStore.setState({
      activeTeam: teamB,
      memberTeamBySession: { [memberSession]: teamA },
      workbenchesBySession: {
        'lead-a': {
          teamName: 'team-a',
          loading: false,
          error: null,
          snapshots: [{
            version: 'team-a-v1',
            generatedAt: '2026-08-10T00:00:00.000Z',
            team: teamA,
            tasks: [],
            messages: [],
          }],
        },
      },
    })
    useTabStore.setState({
      tabs: [{
        sessionId: memberSession,
        title: 'worker-a',
        type: 'team-member',
        status: 'idle',
        sourceSessionId: 'lead-a',
        teamLeadSessionId: 'lead-a',
        teamMemberAgentId: 'worker@team-a',
      }],
      activeTabId: memberSession,
    })

    useTeamStore.getState().handleTeamUpdate('team-a', [{
      agentId: 'worker@team-a',
      role: 'worker',
      status: 'completed',
    }])
    await vi.waitFor(() => {
      expect(useTeamStore.getState().getMemberBySessionId(memberSession)?.status)
        .toBe('completed')
    })
    expect(useTeamStore.getState().activeTeam?.name).toBe('team-b')
    const callsAfterTeamAUpdate = getMemberTranscriptMock.mock.calls.length

    useTeamStore.getState().handleTeamUpdate('team-b', [{
      agentId: 'worker@team-b',
      role: 'worker',
      status: 'completed',
    }])
    await Promise.resolve()

    expect(getMemberTranscriptMock).toHaveBeenCalledTimes(callsAfterTeamAUpdate)
    expect(useTeamStore.getState().getMemberBySessionId(memberSession)?.status)
      .toBe('completed')
    useTabStore.getState().closeTab(memberSession)
  })
})

describe('teamStore workbench timeline', () => {
  beforeEach(() => {
    vi.useRealTimers()
    getWorkbenchForSessionMock.mockReset()
    getWorkbenchMock.mockReset()
    getTeamMock.mockReset()
    useTeamStore.getState().clearTeam()
  })

  afterEach(() => {
    useTeamStore.getState().clearTeam()
  })

  function absentWorkbench(sessionId = 'lead-session') {
    return new ApiError(404, {
      error: 'NOT_FOUND',
      message: `No Agent Teams workbench for session: ${sessionId}`,
    })
  }

  function runSnapshot(incarnationId: string, leadSessionId = 'lead-session') {
    const snapshot = workbench(incarnationId, 'in_progress')
    return { ...snapshot, team: { ...snapshot.team, leadSessionId, incarnationId } }
  }

  async function discover(snapshot: TeamWorkbenchSnapshot) {
    const sessionId = snapshot.team.leadSessionId!
    getWorkbenchForSessionMock.mockResolvedValueOnce({
      sessionId,
      teamName: snapshot.team.name,
      source: snapshot.deletedAt ? 'archive' : 'live',
      snapshots: [snapshot],
    })
    await useTeamStore.getState().fetchTeamForSession(sessionId, { force: true })
  }

  function frame(number: number, version = 's' + number) {
    return { ...runSnapshot('run-1'), version, generatedAt: new Date(number * 1000).toISOString() }
  }

  async function reload(snapshots: TeamWorkbenchSnapshot[]) {
    getWorkbenchForSessionMock.mockResolvedValueOnce({ teamName: 'team-workbench', source: 'archive', snapshots })
    await useTeamStore.getState().fetchTeamForSession('lead-session', { force: true })
  }

  it.each(['session', 'named'])('drops late %s workbench reads across a connection change', async lookup => {
    const original = frame(1)
    await discover(original)
    const request = deferred<unknown>()
    const store = useTeamStore.getState()
    const timeline = () => useTeamStore.getState().workbenchesBySession['lead-session']!
    const read = lookup === 'session' ? getWorkbenchForSessionMock : getWorkbenchMock
    read.mockReturnValueOnce(request.promise)
    const pending = lookup === 'session'
      ? store.fetchTeamForSession('lead-session', { explicit: true })
      : store.fetchWorkbench(original.team.name)
    expect(timeline().loading).toBe(true)
    endConnection()
    endConnection()
    request.resolve(lookup === 'session'
      ? { sessionId: 'lead-session', teamName: original.team.name, source: 'live', snapshots: [frame(2)] }
      : frame(2))
    await pending
    expect(timeline().snapshots.map(snapshot => snapshot.version)).toEqual([original.version])
    expect(timeline()).toMatchObject({ disconnected: true, loading: false })
    expect(timeline().error).toBeTruthy()
    await discover(frame(3))
    expect(timeline().error).toBeNull()
    expect(timeline().disconnected).toBeUndefined()
    expect(timeline().snapshots.map(snapshot => snapshot.version)).toEqual(['s3'])
  })

  it('replaces the previous connection’s native frame and replay cursor even when the team and version match', async () => {
    const original = frame(1)
    original.native = { state: 'running', pendingApprovalIds: ['runtime:turn:request'] }
    await discover(original)
    const store = useTeamStore.getState()
    store.setWorkbenchHistoryIndex('lead-session', 0)
    endConnection()
    const current = frame(1)
    current.tasks[0]!.subject = 'Current connection'
    getWorkbenchMock.mockResolvedValueOnce(current)
    await store.fetchWorkbench(current.team.name)
    const timeline = useTeamStore.getState().workbenchesBySession['lead-session']!
    expect(timeline.error).toBeNull()
    expect(timeline.snapshots).toHaveLength(1)
    expect(timeline.snapshots[0]?.native).toBeUndefined()
    expect(timeline.snapshots[0]?.tasks[0]?.subject).toBe('Current connection')
    expect(useTeamStore.getState().workbenchHistoryIndexBySession['lead-session']).toBeNull()
  })

  describe('Android workbench', () => {
    function connect(device: 'local' | 'LAN' | 'public') {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      if (device === 'local') workspace.projectRoot = '/projects'
      workspace.remote = device === 'public'
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    }

    beforeEach(() => {
      vi.useFakeTimers()
      getMemberTranscriptMock.mockReset()
      sendMemberMessageMock.mockReset()
      updateMemberRuntimeMock.mockReset()
    })

    afterEach(() => {
      vi.mocked(teamsApi.list).mockReset()
      vi.restoreAllMocks()
      vi.useRealTimers()
    })

    it.each(['local', 'LAN', 'public'] as const)('uses only the lead timeline on %s for creation, watcher events and retries', async device => {
      connect(device)
      vi.mocked(teamsApi.list).mockResolvedValueOnce({ teams: [] })
      await useTeamStore.getState().fetchTeams()
      expect(teamsApi.list).toHaveBeenCalledTimes(device === 'local' ? 0 : 1)
      const chat = useChatStore.getState()
      const first = frame(1)
      const identity = { teamName: first.team.name, incarnationId: first.team.incarnationId }
      const response = { sessionId: 'lead-session', ...identity, source: 'live', snapshots: [first] }
      getWorkbenchForSessionMock.mockRejectedValueOnce(new Error('starting')).mockResolvedValue(response)
      chat.handleServerMessage('lead-session', { type: 'team_created', ...identity })
      await vi.advanceTimersByTimeAsync(1500)
      expect(getWorkbenchForSessionMock).toHaveBeenCalledTimes(2)
      expect(useTeamStore.getState().activeTeam?.incarnationId).toBe(identity.incarnationId)
      const second = frame(2)
      second.team.members.push({ agentId: 'new', role: 'reader', status: 'idle' })
      getWorkbenchForSessionMock.mockResolvedValueOnce({ ...response, snapshots: [first, second] })
      chat.handleServerMessage('lead-session', { type: 'team_update', ...identity, members: [second.team.members[2]!] })
      await vi.advanceTimersByTimeAsync(0)
      expect(useTeamStore.getState().activeTeam?.members.at(-1)?.agentId).toBe('new')
      getWorkbenchForSessionMock.mockResolvedValueOnce({ ...response, snapshots: [first, second, frame(3)] })
      chat.handleServerMessage('lead-session', { type: 'team_workbench_updated', ...identity })
      await vi.advanceTimersByTimeAsync(0)
      expect(useTeamStore.getState().workbenchesBySession['lead-session']?.snapshots.map(s => s.version)).toEqual(['s1', 's2', 's3'])
      expect(getWorkbenchForSessionMock.mock.calls).toEqual(Array(4).fill(['lead-session', identity]))
      expect(getTeamMock).not.toHaveBeenCalled()
      expect(getWorkbenchMock).not.toHaveBeenCalled()
    })

    it('keeps the selected frame on failure, rejects unrelated responses and ignores a late result after replacement', async () => {
      connect('LAN')
      const first = frame(1)
      const teamName = first.team.name
      const store = useTeamStore.getState()
      const timeline = () => useTeamStore.getState().workbenchesBySession['lead-session']
      await discover(first)
      store.setWorkbenchHistoryIndex('lead-session', 0)
      getWorkbenchForSessionMock.mockRejectedValueOnce(new Error('offline'))
      await store.fetchWorkbench(teamName)
      expect(timeline()).toMatchObject({ snapshots: [first], error: 'offline', loading: false })
      const response = { sessionId: 'lead-session', teamName, source: 'live', snapshots: [first, frame(2)] }
      for (const invalid of [
        { ...response, sessionId: 'other' },
        { ...response, snapshots: [runSnapshot('old-run')] },
        { ...response, snapshots: [runSnapshot('old-run'), frame(2)] },
        { ...response, teamName: 'unrelated' },
        { ...response, snapshots: [] },
      ]) {
        getWorkbenchForSessionMock.mockResolvedValueOnce(invalid)
        await store.fetchWorkbench(teamName)
        expect(timeline()?.snapshots).toEqual([first])
        expect(timeline()?.error).toBeTruthy()
      }
      expect(useTeamStore.getState().workbenchHistoryIndexBySession['lead-session']).toBe(0)
      getWorkbenchForSessionMock.mockResolvedValueOnce(response)
      await store.fetchWorkbench(teamName)
      expect(timeline()).toMatchObject({ snapshots: response.snapshots, error: null, loading: false })
      const pending = deferred<typeof response>()
      getWorkbenchForSessionMock.mockReturnValueOnce(pending.promise)
      const late = store.fetchWorkbench(teamName)
      const replacement = runSnapshot('run-2')
      await discover(replacement)
      pending.resolve(response)
      await late
      expect(timeline()).toMatchObject({ snapshots: [replacement], error: null, loading: false })
    })

    it('uses the event lead when creation was missed and skips ambiguous or retired team names', async () => {
      connect('public')
      const store = useTeamStore.getState()
      const first = frame(1)
      const name = first.team.name
      const identity = { incarnationId: first.team.incarnationId }
      getWorkbenchForSessionMock.mockResolvedValueOnce({ sessionId: 'lead-session', teamName: name, source: 'live', snapshots: [first] })
      store.handleTeamWorkbenchUpdated(name, identity, 'lead-session')
      await vi.advanceTimersByTimeAsync(0)
      expect(useTeamStore.getState().activeTeam?.incarnationId).toBe(first.team.incarnationId)
      await discover(runSnapshot('run-2', 'other-lead'))
      getWorkbenchForSessionMock.mockClear()
      await store.fetchTeamDetail(name)
      await store.fetchWorkbench(name)
      store.handleTeamUpdate(name, [{ agentId: 'unknown', role: 'reader', status: 'idle' }])
      const worker = { ...first.team.members[1]!, status: 'error' as const }
      const status = (id: string) => useTeamStore.getState().workbenchesBySession[id]?.snapshots.at(-1)?.team.members[1]?.status
      store.handleTeamUpdate(name, [worker])
      expect([status('lead-session'), status('other-lead')]).toEqual(['running', 'running'])
      store.handleTeamUpdate(name, [worker], undefined, 'other-lead')
      expect([status('lead-session'), status('other-lead')]).toEqual(['running', 'error'])
      store.handleTeamWorkbenchUpdated(name, { incarnationId: 'obsolete' }, 'other-lead')
      expect(getWorkbenchForSessionMock).not.toHaveBeenCalled()
      expect(getTeamMock).not.toHaveBeenCalled()
      expect(getWorkbenchMock).not.toHaveBeenCalled()
    })

    it('retires automatic creation retries and the outstanding frame when the connection changes', async () => {
      connect('local')
      const first = frame(1)
      const response = { sessionId: 'lead-session', teamName: first.team.name, source: 'live', snapshots: [first] }
      const pending = deferred<typeof response>()
      getWorkbenchForSessionMock.mockReturnValueOnce(pending.promise).mockResolvedValue(response)
      useTeamStore.getState().handleTeamCreated(first.team.name, 'lead-session', { incarnationId: first.team.incarnationId })
      endConnection()
      pending.resolve(response)
      await vi.advanceTimersByTimeAsync(8000)
      expect(getWorkbenchForSessionMock).toHaveBeenCalledTimes(1)
      expect(useTeamStore.getState().workbenchesBySession['lead-session']).toMatchObject({ loading: false, snapshots: [] })
      expect(useTeamStore.getState().activeTeam).toBeNull()
    })

    it('rejects activity lookups from a different lead or a previous connection before opening a member', async () => {
      connect('LAN')
      const store = useTeamStore.getState()
      const first = frame(1)
      const response = { sessionId: 'lead-session', teamName: first.team.name, source: 'archive', snapshots: [first] }
      const open = vi.spyOn(store, 'openMemberSession').mockImplementation(() => {})
      const lookup = () => store.openMemberFromActivity('lead-session', first.team.name, 'worker', 1000)
      getWorkbenchForSessionMock.mockResolvedValueOnce({ ...response, snapshots: [runSnapshot('run-1', 'other-lead')] })
      expect(await lookup()).toBe(false)
      const pending = deferred<typeof response>()
      getWorkbenchForSessionMock.mockReturnValueOnce(pending.promise)
      const late = lookup()
      endConnection()
      pending.resolve(response)
      expect(await late).toBe(false)
      expect(open).not.toHaveBeenCalled()
    })

    it.each(['local', 'LAN', 'public'] as const)('reads the selected execution on %s and refuses both member writes', async device => {
      connect(device)
      const snapshot = frame(1)
      const member = snapshot.team.members[1]!
      member.sessionId = 'worker-cli'
      const id = memberSessionId(member.agentId, snapshot.team.incarnationId)
      await discover(snapshot)
      const store = useTeamStore.getState()
      getMemberTranscriptMock.mockResolvedValueOnce({
        memberSessionId: 'worker-cli', messages: [{ id: 'msg', type: 'user', content: 'kept', timestamp: snapshot.generatedAt }],
      }).mockRejectedValueOnce(new Error('offline'))
      await store.refreshMemberSession(id)
      await store.refreshMemberSession(id)
      expect(getMemberTranscriptMock).toHaveBeenCalledWith(snapshot.team.name, member.agentId, {
        leadSessionId: 'lead-session', memberSessionId: 'worker-cli', incarnationId: snapshot.team.incarnationId,
      })
      expect(useChatStore.getState().sessions[id]?.messages[0]).toMatchObject({ type: 'user_text', content: 'kept' })
      expect(store.getMemberWriteAccess(id)).toBe('readonly')
      await expect(store.sendMessageToMember(id, 'send')).rejects.toBeInstanceOf(ApiError)
      await expect(store.updateMemberRuntime(id, { providerId: null, modelId: 'changed' })).rejects.toBeInstanceOf(ApiError)
      expect(sendMemberMessageMock).not.toHaveBeenCalled()
      expect(updateMemberRuntimeMock).not.toHaveBeenCalled()
    })
  })

  it.each([
    ['named', 'A'], ['named', 'B'], ['session', 'A'], ['session', 'B'],
  ])('converges on B with cold %s lookup first and %s responding first', async (first, response) => {
    const a = runSnapshot('run-1')
    const b = runSnapshot('run-2')
    const store = useTeamStore.getState()
    const start = (entry: string, snapshot: TeamWorkbenchSnapshot) => {
      if (entry === 'named') {
        const read = deferred<TeamWorkbenchSnapshot>()
        getWorkbenchMock.mockReturnValueOnce(read.promise)
        const done = store.fetchWorkbench(snapshot.team.name)
        return () => { read.resolve(snapshot); return done }
      }
      const read = deferred<{ teamName: string; snapshots: TeamWorkbenchSnapshot[] }>()
      getWorkbenchForSessionMock.mockReturnValueOnce(read.promise)
      const done = store.fetchTeamForSession('lead-session', { explicit: true, force: true })
      return () => { read.resolve({ teamName: snapshot.team.name, snapshots: [snapshot] }); return done }
    }
    const finishA = start(first, a)
    const finishB = start(first === 'named' ? 'session' : 'named', b)
    if (response === 'A') {
      await finishA()
      await finishB()
    } else {
      await finishB()
      await finishA()
    }
    const state = useTeamStore.getState()
    expect(state.workbenchesBySession['lead-session']).toMatchObject({ loading: false, error: null, snapshots: [b] })
    expect(state.activeTeam?.incarnationId).toBe('run-2')
  })

  it.each(['first read', 'retry', 'update'])('keeps announced B over a same-name archive until its %s', async via => {
    vi.useFakeTimers()
    try {
      const a = { ...runSnapshot('run-1'), deletedAt: '2026-08-08T00:00:01.500Z' }
      const b = runSnapshot('run-2')
      const identity = { teamName: b.team.name, incarnationId: b.team.incarnationId }
      const first = deferred<TeamWorkbenchSnapshot>()
      getTeamMock.mockRejectedValue(new Error('roster not ready'))
      getWorkbenchMock.mockReturnValueOnce(first.promise).mockRejectedValue(new Error('not ready'))
      const chat = useChatStore.getState()
      chat.handleServerMessage('lead-session', { type: 'team_created', ...identity })
      await discover(a)
      expect(useTeamStore.getState().teamNameBySession['lead-session']).toBe(b.team.name)

      if (via === 'first read') {
        first.resolve(b)
      } else {
        first.reject(new Error('not ready'))
        if (via === 'retry') {
          getWorkbenchMock.mockResolvedValueOnce(b)
          await vi.advanceTimersByTimeAsync(1500)
        } else {
          await vi.advanceTimersByTimeAsync(9000)
          expect(getWorkbenchMock).toHaveBeenCalledTimes(4)
          getWorkbenchMock.mockResolvedValueOnce(b)
          chat.handleServerMessage('lead-session', { type: 'team_workbench_updated', ...identity })
        }
      }
      await vi.advanceTimersByTimeAsync(0)
      expect(useTeamStore.getState().workbenchesBySession['lead-session']).toMatchObject({
        source: 'live', snapshots: [b], loading: false, error: null,
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['success', 'failure'])('retires all creation retries after a cold reconnect to B (%s)', async outcome => {
    vi.useFakeTimers()
    try {
      const a = runSnapshot('run-1')
      const b = runSnapshot('run-2')
      const store = useTeamStore.getState()
      getTeamMock.mockRejectedValueOnce(new Error('not ready')).mockResolvedValue(a.team)
      getWorkbenchMock.mockRejectedValueOnce(new Error('not ready')).mockResolvedValue(a)
      store.handleTeamCreated(a.team.name, 'lead-session', { incarnationId: 'run-1' })
      await vi.advanceTimersByTimeAsync(0)
      await discover(b)
      const pending = deferred<TeamWorkbenchSnapshot>()
      getWorkbenchMock.mockReturnValueOnce(pending.promise)
      const refresh = store.fetchWorkbench(b.team.name, { incarnationId: 'run-2' })
      const timeline = () => useTeamStore.getState().workbenchesBySession['lead-session']
      for (const delta of [1500, 2500, 4000]) {
        await vi.advanceTimersByTimeAsync(delta)
        expect(timeline()).toMatchObject({ loading: true, error: null, snapshots: [b] })
      }
      expect(getTeamMock).toHaveBeenCalledTimes(1)
      expect(getWorkbenchMock).toHaveBeenCalledTimes(2)
      if (outcome === 'success') pending.resolve({ ...b, version: 'new-B' })
      else pending.reject(new Error('B unavailable'))
      await refresh
      expect(timeline()?.loading).toBe(false)
      expect(timeline()?.error).toBe(outcome === 'success' ? null : 'B unavailable')
      expect(timeline()?.snapshots.at(-1)?.version).toBe(outcome === 'success' ? 'new-B' : b.version)
      expect(useTeamStore.getState().activeTeam?.incarnationId).toBe('run-2')
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports explicit discovery failures, empty results and recovery while background reads stay silent', async () => {
    const store = useTeamStore.getState()
    const timeline = () => useTeamStore.getState().workbenchesBySession['lead-session']
    const open = () => store.fetchTeamForSession('lead-session', { force: true, explicit: true })
    getWorkbenchForSessionMock.mockRejectedValueOnce(new Error('background'))
    await store.fetchTeamForSession('lead-session')
    expect(timeline()).toBeUndefined()
    const first = deferred<never>()
    getWorkbenchForSessionMock.mockReturnValueOnce(first.promise)
    const load = open()
    expect(timeline()).toMatchObject({ loading: true, snapshots: [], error: null })
    first.reject(new Error('offline'))
    await load
    expect(timeline()).toMatchObject({ loading: false, snapshots: [], error: 'offline' })
    getWorkbenchForSessionMock.mockRejectedValueOnce(absentWorkbench())
    await open()
    expect(timeline()).toMatchObject({ loading: false, snapshots: [], error: null })
    const a = frame(1)
    await reload([a])
    expect(timeline()?.source).toBe('archive')
    getWorkbenchForSessionMock.mockRejectedValueOnce(new Error('refresh failed'))
    await open()
    expect(timeline()).toMatchObject({ loading: false, snapshots: [a], error: 'refresh failed', source: 'archive' })
    getWorkbenchMock.mockResolvedValueOnce(frame(2))
    await store.fetchWorkbench(a.team.name)
    expect(timeline()).toMatchObject({ loading: false, error: null, source: 'live' })
  })

  it('tracks the selected frame across the 200-frame window, bulk reload and a deletion frame', async () => {
    const store = useTeamStore.getState()
    const frames = Array.from({ length: 202 }, (_, i) => frame(i + 1))
    await reload(frames.slice(0, 200))
    store.setWorkbenchHistoryIndex('lead-session', 50)
    const selected = () => {
      const state = useTeamStore.getState()
      return state.workbenchesBySession['lead-session']?.snapshots[state.workbenchHistoryIndexBySession['lead-session']!]
    }
    getWorkbenchMock.mockResolvedValueOnce(frames[200])
    await store.fetchWorkbench('team-workbench')
    expect(selected()?.version).toBe('s51')
    await reload(frames)
    expect(selected()?.version).toBe('s51')
    store.handleTeamDeleted('team-workbench', 'lead-session')
    expect(selected()?.version).toBe('s51')
  })

  it('keeps the middle frame when the archive captured all three versions at different times', async () => {
    const store = useTeamStore.getState()
    await reload([frame(11, 'A'), frame(21, 'B'), frame(31, 'C')])
    store.setWorkbenchHistoryIndex('lead-session', 1)
    await reload([frame(10, 'A'), frame(20, 'B'), frame(30, 'C')])
    const state = useTeamStore.getState()
    expect(state.workbenchHistoryIndexBySession['lead-session']).toBe(1)
    expect(state.workbenchesBySession['lead-session']?.historyEvicted).toBeFalsy()
  })

  it('does not guess between repeated version sequences with different capture times', async () => {
    const store = useTeamStore.getState()
    await reload([frame(11, 'A'), frame(21, 'B'), frame(31, 'C')])
    store.setWorkbenchHistoryIndex('lead-session', 1)
    await reload([frame(10, 'A'), frame(20, 'B'), frame(30, 'C'), frame(40, 'A'), frame(50, 'B'), frame(60, 'C')])
    const state = useTeamStore.getState()
    expect(state.workbenchHistoryIndexBySession['lead-session']).toBe(0)
    expect(state.workbenchesBySession['lead-session']?.historyEvicted).toBe(true)
  })

  it('distinguishes X-Y-X on reload, marks an evicted frame and clears the notice on seek', async () => {
    const store = useTeamStore.getState()
    const state = () => useTeamStore.getState()
    const a = frame(1, 'X')
    const y = frame(2, 'Y')
    const b = frame(3, 'X')
    await reload([a, y, b])
    store.setWorkbenchHistoryIndex('lead-session', 2)
    await reload([frame(0), a, y, b])
    expect(state().workbenchHistoryIndexBySession['lead-session']).toBe(3)
    store.setWorkbenchHistoryIndex('lead-session', 1)
    await reload([y, b])
    expect(state().workbenchHistoryIndexBySession['lead-session']).toBe(0)
    expect(state().workbenchesBySession['lead-session']?.historyEvicted).toBe(true)
    getWorkbenchMock.mockResolvedValueOnce(frame(4))
    await store.fetchWorkbench('team-workbench')
    expect(state().workbenchesBySession['lead-session']?.historyEvicted).toBe(true)
    store.setWorkbenchHistoryIndex('lead-session', null)
    expect(state().workbenchesBySession['lead-session']?.historyEvicted).toBeFalsy()
    expect(state().workbenchHistoryIndexBySession['lead-session']).toBeNull()
  })

  it('keeps the newer named request through an earlier session replacement of a cached run', async () => {
    const old = runSnapshot('run-0')
    await discover(old)
    const store = useTeamStore.getState()
    store.setWorkbenchHistoryIndex('lead-session', 0)
    const a = runSnapshot('run-1')
    const b = runSnapshot('run-2')
    const pending = deferred<TeamWorkbenchSnapshot>()
    getWorkbenchMock.mockReturnValueOnce(pending.promise)
    const earlier = discover(a)
    const newer = store.fetchWorkbench(b.team.name)
    await earlier
    expect(useTeamStore.getState().workbenchesBySession['lead-session']?.loading).toBe(true)
    pending.resolve(b)
    await newer
    const state = useTeamStore.getState()
    expect(state.workbenchesBySession['lead-session']).toMatchObject({ loading: false, snapshots: [b] })
    expect(state.workbenchHistoryIndexBySession['lead-session']).toBeNull()
  })

  it('keeps a new run and its cursor when the explicit refresh of A finishes late', async () => {
    const a = runSnapshot('run-1')
    const b = runSnapshot('run-2')
    b.team.name = 'new-team'
    await discover(a)
    const store = useTeamStore.getState()
    store.setWorkbenchHistoryIndex('lead-session', 0)
    const pending = deferred<never>()
    getWorkbenchForSessionMock.mockReturnValueOnce(pending.promise)
    const request = store.fetchTeamForSession('lead-session', { force: true, explicit: true })
    getWorkbenchMock.mockResolvedValueOnce(b)
    await store.fetchWorkbench(b.team.name)
    expect(useTeamStore.getState().workbenchHistoryIndexBySession['lead-session']).toBeNull()
    store.setWorkbenchHistoryIndex('lead-session', 0)
    pending.reject(new Error('late A'))
    await request
    const state = useTeamStore.getState()
    expect(state.workbenchesBySession['lead-session']).toMatchObject({ snapshots: [b], error: null, loading: false })
    expect(state.workbenchHistoryIndexBySession['lead-session']).toBe(0)
  })

  it('keeps fuller same-run history when a named poll confirms the same last frame first', async () => {
    const store = useTeamStore.getState()
    const pending = deferred<{ teamName: string; snapshots: TeamWorkbenchSnapshot[] }>()
    getWorkbenchForSessionMock.mockReturnValueOnce(pending.promise)
    const request = store.fetchTeamForSession('lead-session')
    const current = frame(2)
    current.team.members[1]!.activity = 'active'
    getWorkbenchMock.mockResolvedValueOnce(current)
    await store.fetchWorkbench(current.team.name)
    store.setWorkbenchHistoryIndex('lead-session', 0)
    pending.resolve({ teamName: current.team.name, snapshots: [frame(1), frame(2)] })
    await request
    const state = useTeamStore.getState()
    expect(state.workbenchesBySession['lead-session']?.snapshots).toEqual([frame(1), current])
    expect(state.workbenchHistoryIndexBySession['lead-session']).toBe(1)
  })

  it.each([200, 201])('backfills a delayed history behind live updates through s%i', async last => {
    const store = useTeamStore.getState()
    const pending = deferred<{ teamName: string; snapshots: TeamWorkbenchSnapshot[] }>()
    getWorkbenchForSessionMock.mockReturnValueOnce(pending.promise)
    const read = store.fetchTeamForSession('lead-session')
    const frames = Array.from({ length: 200 }, (_, i) => frame(i + 1))
    const live = [frame(199), frame(200)]
    if (last === 201) live.push(frame(201))
    for (const snapshot of live) {
      snapshot.team.members[1]!.activity = 'active'
      getTeamMock.mockResolvedValueOnce(snapshot.team)
      getWorkbenchMock.mockResolvedValueOnce(snapshot)
      useChatStore.getState().handleServerMessage('lead-session', {
        type: 'team_workbench_updated', teamName: snapshot.team.name,
      })
      await Promise.resolve()
    }
    store.setWorkbenchHistoryIndex('lead-session', 0)
    pending.resolve({ teamName: 'team-workbench', snapshots: frames })
    await read
    const state = useTeamStore.getState()
    const timeline = state.workbenchesBySession['lead-session']!
    expect(timeline.snapshots).toHaveLength(200)
    expect(timeline.snapshots).toEqual([...frames.slice(last - 200, 198), ...live])
    expect(timeline.snapshots[state.workbenchHistoryIndexBySession['lead-session']!]?.version).toBe('s199')
    expect(timeline.source).toBe('live')
  })

  it('keeps a selected same-version refresh with its neighbor and falls back if it disappears', async () => {
    const first = frame(1)
    const tail = frame(2)
    const store = useTeamStore.getState()
    await reload([first, tail])
    store.setWorkbenchHistoryIndex('lead-session', 1)
    await reload([frame(0), first, frame(3, tail.version)])
    expect(useTeamStore.getState().workbenchHistoryIndexBySession['lead-session']).toBe(2)
    expect(useTeamStore.getState().workbenchesBySession['lead-session']?.historyEvicted).toBeFalsy()
    await reload([frame(4)])
    expect(useTeamStore.getState().workbenchHistoryIndexBySession['lead-session']).toBe(0)
    expect(useTeamStore.getState().workbenchesBySession['lead-session']?.historyEvicted).toBe(true)
  })

  it.each(['explicit', 'background'])('keeps a failed picture through retry and silent failure (%s first)', async first => {
    const store = useTeamStore.getState()
    const timeline = () => useTeamStore.getState().workbenchesBySession['lead-session']
    const open = () => store.fetchTeamForSession('lead-session', { force: true, explicit: true })
    const a = frame(1)
    await discover(a)
    getWorkbenchForSessionMock.mockRejectedValueOnce(new Error('offline'))
    await open()
    const retry = deferred<never>()
    const silent = deferred<never>()
    getWorkbenchForSessionMock.mockReturnValueOnce(retry.promise).mockReturnValueOnce(silent.promise)
    const visible = open()
    const background = store.fetchTeamForSession('lead-session', { force: true })
    expect(timeline()).toMatchObject({ loading: true, error: 'offline', snapshots: [a] })
    if (first === 'background') {
      silent.reject(new Error('silent'))
      await background
      expect(timeline()).toMatchObject({ loading: true, error: 'offline' })
    }
    retry.reject(new Error('retry failed'))
    await visible
    expect(timeline()).toMatchObject({ loading: false, error: 'retry failed', snapshots: [a] })
    if (first === 'explicit') {
      silent.reject(new Error('silent'))
      await background
    }
    expect(timeline()?.error).toBe('retry failed')
    getWorkbenchForSessionMock.mockResolvedValueOnce({ teamName: a.team.name, snapshots: [a, frame(2)], source: 'live' })
    const recovery = open()
    expect(timeline()).toMatchObject({ loading: true, error: 'retry failed' })
    await recovery
    expect(timeline()).toMatchObject({ loading: false, error: null, snapshots: [a, frame(2)] })
  })

  it.each(['session archive', 'named frame'])('keeps C retryable after rejecting an older B %s', async entry => {
    const store = useTeamStore.getState()
    const timeline = () => useTeamStore.getState().workbenchesBySession['lead-session']
    const retry = () => store.fetchTeamForSession('lead-session', { force: true, explicit: true })
    const b = runSnapshot('run-2')
    const c = runSnapshot('run-3')
    b.team.createdAt = '100000'
    c.team.createdAt = '102000'
    await discover(c)
    getWorkbenchForSessionMock.mockRejectedValueOnce(new Error('refresh failed'))
    await retry()
    const failed = { source: 'live', snapshots: [c], error: 'refresh failed', loading: false }
    expect(timeline()).toMatchObject(failed)

    if (entry === 'session archive') {
      getWorkbenchForSessionMock.mockResolvedValueOnce({ teamName: b.team.name, source: 'archive', snapshots: [b] })
      await retry()
    } else {
      getWorkbenchMock.mockResolvedValueOnce(b)
      await store.fetchWorkbench(c.team.name)
    }
    expect(timeline()).toMatchObject(failed)

    const fresh = { ...c, version: 'refreshed' }
    getWorkbenchForSessionMock.mockResolvedValueOnce({ teamName: c.team.name, source: 'live', snapshots: [fresh] })
    const recovery = retry()
    expect(timeline()).toMatchObject({ ...failed, loading: true })
    await recovery
    expect(timeline()).toMatchObject({ source: 'live', snapshots: [fresh], error: null, loading: false })
  })

  it('keeps a first explicit failure visible when a silent lookup also fails', async () => {
    const store = useTeamStore.getState()
    const explicit = deferred<never>()
    getWorkbenchForSessionMock.mockReturnValueOnce(explicit.promise).mockRejectedValueOnce(absentWorkbench())
    const opened = store.fetchTeamForSession('lead-session', { explicit: true, force: true })
    await store.fetchTeamForSession('lead-session', { force: true })
    explicit.reject(new Error('first read failed'))
    await opened
    expect(useTeamStore.getState().workbenchesBySession['lead-session']).toMatchObject({
      snapshots: [], loading: false, error: 'first read failed',
    })
  })

  it('keeps an explicit refresh pending through a same-run background success but releases it for B', async () => {
    const store = useTeamStore.getState()
    const timeline = () => useTeamStore.getState().workbenchesBySession['lead-session']
    const a = frame(1)
    await discover(a)
    const explicit = deferred<never>()
    getWorkbenchForSessionMock.mockReturnValueOnce(explicit.promise)
    const visible = store.fetchTeamForSession('lead-session', { explicit: true, force: true })
    await discover(frame(2))
    expect(timeline()).toMatchObject({ loading: true, snapshots: [frame(2)] })
    explicit.reject(new Error('manual refresh failed'))
    await visible
    expect(timeline()).toMatchObject({ loading: false, error: 'manual refresh failed', snapshots: [frame(2)] })

    const retry = deferred<never>()
    getWorkbenchForSessionMock.mockReturnValueOnce(retry.promise)
    const waiting = store.fetchTeamForSession('lead-session', { explicit: true, force: true })
    const b = runSnapshot('run-2')
    await discover(b)
    expect(timeline()).toMatchObject({ loading: false, error: null, snapshots: [b] })
    retry.reject(new Error('late A'))
    await waiting
    expect(timeline()).toMatchObject({ loading: false, error: null, snapshots: [b] })
  })

  it.each([1, 2])('ignores a named s%i that predates a failed explicit retry', async version => {
    const store = useTeamStore.getState()
    const retry = () => store.fetchTeamForSession('lead-session', { force: true, explicit: true })
    await discover(frame(2))
    getWorkbenchForSessionMock.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('manual failure'))
    await retry()
    const pending = deferred<TeamWorkbenchSnapshot>()
    getWorkbenchMock.mockReturnValueOnce(pending.promise)
    const poll = store.fetchWorkbench('team-workbench')
    await retry()
    pending.resolve(frame(version))
    await poll
    expect(useTeamStore.getState().workbenchesBySession['lead-session']).toMatchObject({
      snapshots: [frame(2)], loading: false, error: 'manual failure',
    })
  })

  it('ignores a background lookup that predates a failed explicit refresh', async () => {
    const store = useTeamStore.getState()
    await discover(frame(2))
    const silent = deferred<{ teamName: string; snapshots: TeamWorkbenchSnapshot[] }>()
    getWorkbenchForSessionMock.mockReturnValueOnce(silent.promise).mockRejectedValueOnce(new Error('manual failure'))
    const background = store.fetchTeamForSession('lead-session', { force: true })
    await store.fetchTeamForSession('lead-session', { force: true, explicit: true })
    silent.resolve({ teamName: 'team-workbench', snapshots: [frame(1)] })
    await background
    expect(useTeamStore.getState().workbenchesBySession['lead-session']).toMatchObject({
      snapshots: [frame(2)], loading: false, error: 'manual failure',
    })
  })

  it.each(['success', 'failure'])('ignores late named reads after reconnect switches runs (%s)', async outcome => {
    const old = runSnapshot('run-1')
    const current = runSnapshot('run-2')
    await discover(old)
    useTeamStore.getState().setWorkbenchHistoryIndex('lead-session', 0)
    const snapshot = deferred<TeamWorkbenchSnapshot>()
    const detail = deferred<TeamWorkbenchSnapshot['team']>()
    getWorkbenchMock.mockReturnValueOnce(snapshot.promise)
    getTeamMock.mockReturnValueOnce(detail.promise)
    const store = useTeamStore.getState()
    const reads = [store.fetchWorkbench(old.team.name), store.fetchTeamDetail(old.team.name)]

    await discover(current)
    if (outcome === 'success') {
      snapshot.resolve(old)
      detail.resolve(old.team)
    } else {
      snapshot.reject(new Error('old workbench failed'))
      detail.reject(new Error('old roster failed'))
    }
    await Promise.all(reads)

    const state = useTeamStore.getState()
    expect(state.activeTeam?.incarnationId).toBe('run-2')
    expect(state.workbenchHistoryIndexBySession['lead-session']).toBeNull()
    expect(state.error).toBeNull()
    expect(state.workbenchesBySession['lead-session']).toMatchObject({
      loading: false, error: null, snapshots: [current],
    })
  })

  it('starts a fresh timeline on a named refresh and ignores a late discovery for the previous run', async () => {
    const old = runSnapshot('run-1')
    const current = runSnapshot('run-2')
    await discover(old)
    const store = useTeamStore.getState()
    store.setWorkbenchHistoryIndex('lead-session', 0)
    const pending = deferred<{ teamName: string; snapshots: TeamWorkbenchSnapshot[] }>()
    getWorkbenchForSessionMock.mockReturnValueOnce(pending.promise)
    const discovery = store.fetchTeamForSession('lead-session', { force: true })
    getWorkbenchMock.mockResolvedValueOnce(current)
    await store.fetchWorkbench(current.team.name)

    const checkCurrent = () => {
      const state = useTeamStore.getState()
      expect(state.workbenchHistoryIndexBySession['lead-session'] ?? null).toBeNull()
      expect(state.workbenchesBySession['lead-session']?.snapshots).toEqual([current])
    }
    checkCurrent()
    pending.resolve({ teamName: old.team.name, snapshots: [old] })
    await discovery
    checkCurrent()
  })

  it('keeps the cursor on duplicate creation but retires old reads and retries when the lead changes teams', async () => {
    vi.useFakeTimers()
    try {
      const old = runSnapshot('run-1')
      const current = runSnapshot('run-2')
      current.team.name = 'another-team'
      const store = useTeamStore.getState()
      await discover(old)
      store.setWorkbenchHistoryIndex('lead-session', 0)
      const pending = deferred<TeamWorkbenchSnapshot>()
      getWorkbenchMock.mockReturnValueOnce(pending.promise).mockResolvedValue(current)
      getTeamMock.mockResolvedValueOnce(old.team).mockResolvedValue(current.team)
      store.handleTeamCreated(old.team.name, 'lead-session', { incarnationId: 'run-1' })
      expect(useTeamStore.getState().workbenchHistoryIndexBySession['lead-session']).toBe(0)
      store.handleTeamCreated(current.team.name, 'lead-session', { incarnationId: 'run-2' })
      await vi.advanceTimersByTimeAsync(0)
      pending.resolve(old)
      await vi.advanceTimersByTimeAsync(0)

      const state = useTeamStore.getState()
      expect(state.workbenchHistoryIndexBySession['lead-session'] ?? null).toBeNull()
      expect(state.workbenchesBySession['lead-session']?.snapshots).toEqual([current])
      expect(state.teamNameBySession['lead-session']).toBe(current.team.name)
      await vi.advanceTimersByTimeAsync(8000)
      expect(getWorkbenchMock.mock.calls.filter(([name]) => name === old.team.name)).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ['success', 'archive'],
    ['failure', 'archive'],
    ['success', 'live'],
    ['failure', 'live'],
  ])('routes loading and %s to the live session when %s opens first', async (outcome, first) => {
    const archive = { ...runSnapshot('run-1'), deletedAt: '2026-08-08T00:00:03.000Z' }
    const live = runSnapshot('run-2', 'second-lead')
    await discover(first === 'archive' ? archive : live)
    await discover(first === 'archive' ? live : archive)
    const pending = deferred<TeamWorkbenchSnapshot>()
    getWorkbenchMock.mockReturnValueOnce(pending.promise)
    const refresh = useTeamStore.getState().fetchWorkbench(live.team.name)
    const timelines = () => useTeamStore.getState().workbenchesBySession
    expect(timelines()['lead-session']?.loading).toBe(false)
    expect(timelines()['second-lead']?.loading).toBe(true)
    if (outcome === 'success') pending.resolve(live)
    else pending.reject(new Error('refresh failed'))
    await refresh
    expect(timelines()['lead-session']).toMatchObject({ loading: false, error: null, snapshots: [archive] })
    expect(timelines()['second-lead']).toMatchObject({
      loading: false, error: outcome === 'success' ? null : 'refresh failed',
    })
  })

  it('keeps the live read when an archived lead switches to a different team', async () => {
    const archive = { ...runSnapshot('run-1'), deletedAt: '2026-08-08T00:00:03.000Z' }
    const live = runSnapshot('run-2', 'second-lead')
    await discover(archive)
    await discover(live)
    const pending = deferred<TeamWorkbenchSnapshot>()
    getWorkbenchMock.mockReturnValueOnce(pending.promise)
    const refresh = useTeamStore.getState().fetchWorkbench(live.team.name)
    const other = runSnapshot('run-3')
    other.team.name = 'another-team'
    await discover(other)
    pending.resolve({ ...live, version: 'latest' })
    await refresh
    const timelines = useTeamStore.getState().workbenchesBySession
    expect(timelines['second-lead']?.loading).toBe(false)
    expect(timelines['second-lead']?.snapshots.at(-1)?.version).toBe('latest')
    expect(timelines['lead-session']?.snapshots).toEqual([other])
  })

  it.each(['response', 'creation'])('ends the previous lead’s loading state on a change of lead via %s', async via => {
    const old = runSnapshot('run-1')
    const next = runSnapshot('run-2', 'second-lead')
    await discover(old)
    const store = useTeamStore.getState()
    const pending = deferred<TeamWorkbenchSnapshot>()
    getWorkbenchMock.mockReturnValueOnce(pending.promise)
    const read = store.fetchWorkbench(old.team.name)
    if (via === 'creation') {
      getTeamMock.mockResolvedValueOnce(next.team)
      getWorkbenchMock.mockResolvedValueOnce(next)
      store.handleTeamCreated(next.team.name, 'second-lead', { incarnationId: next.team.incarnationId })
    }
    pending.resolve(via === 'creation' ? old : next)
    await read
    const timelines = useTeamStore.getState().workbenchesBySession
    expect(timelines['lead-session']).toMatchObject({ loading: false, error: null, snapshots: [old] })
    expect(timelines['second-lead']?.snapshots).toEqual([next])
  })

  it('keeps the first durable discovery when earlier cold reads return a different run', async () => {
    const old = runSnapshot('run-1')
    const current = runSnapshot('run-2')
    const detail = deferred<TeamWorkbenchSnapshot['team']>()
    const pending = deferred<TeamWorkbenchSnapshot>()
    getTeamMock.mockReturnValueOnce(detail.promise)
    getWorkbenchMock.mockReturnValueOnce(pending.promise)
    const store = useTeamStore.getState()
    const reads = [store.fetchWorkbench(old.team.name), store.fetchTeamDetail(old.team.name)]
    await discover(current)
    pending.resolve(old)
    detail.resolve(old.team)
    await Promise.all(reads)
    expect(useTeamStore.getState().activeTeam?.incarnationId).toBe('run-2')
    expect(useTeamStore.getState().workbenchesBySession['lead-session']?.snapshots).toEqual([current])
  })

  it('keeps a newer team refresh pending when a previous team finishes on the same lead', async () => {
    const old = runSnapshot('run-1')
    const next = runSnapshot('run-2')
    next.team.name = 'another-team'
    await discover(old)
    const oldRead = deferred<TeamWorkbenchSnapshot>()
    const newRead = deferred<TeamWorkbenchSnapshot>()
    getWorkbenchMock.mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(newRead.promise)
    getTeamMock.mockResolvedValueOnce(old.team)
    useChatStore.getState().handleServerMessage('lead-session', {
      type: 'team_workbench_updated', teamName: old.team.name, incarnationId: old.team.incarnationId,
    })
    await discover(next)
    const refresh = useTeamStore.getState().fetchWorkbench(next.team.name)
    oldRead.reject(new Error('old team went away'))
    await Promise.resolve()
    const timeline = () => useTeamStore.getState().workbenchesBySession['lead-session']
    expect(timeline()).toMatchObject({ loading: true, error: null, snapshots: [next] })
    newRead.resolve(next)
    await refresh
    expect(timeline()?.loading).toBe(false)
  })

  it('keeps a newer named response when discovery for the same lead started before first hydration', async () => {
    const old = runSnapshot('run-1')
    const current = runSnapshot('run-2')
    const first = deferred<{ teamName: string; snapshots: TeamWorkbenchSnapshot[] }>()
    getWorkbenchForSessionMock.mockReturnValueOnce(first.promise)
    const store = useTeamStore.getState()
    const discovery = store.fetchTeamForSession('lead-session')
    getWorkbenchMock.mockResolvedValueOnce(current)
    await store.fetchWorkbench(current.team.name)
    first.resolve({ teamName: old.team.name, snapshots: [old] })
    await discovery
    expect(useTeamStore.getState().workbenchesBySession['lead-session']?.snapshots).toEqual([current])
  })

  it('waits for the announced run when the first reads after creation still serve the old one', async () => {
    vi.useFakeTimers()
    try {
      const old = runSnapshot('run-1')
      const current = runSnapshot('run-2')
      await discover(old)
      getTeamMock.mockResolvedValueOnce(old.team).mockResolvedValue(current.team)
      getWorkbenchMock.mockResolvedValueOnce(old).mockResolvedValue(current)
      useChatStore.getState().handleServerMessage('lead-session', {
        type: 'team_created', teamName: current.team.name, incarnationId: current.team.incarnationId,
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(useTeamStore.getState().activeTeam).toBeNull()
      expect(useTeamStore.getState().workbenchesBySession['lead-session']).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1500)
      expect(useTeamStore.getState().activeTeam?.incarnationId).toBe('run-2')
      expect(useTeamStore.getState().workbenchesBySession['lead-session']?.snapshots).toEqual([current])
    } finally {
      vi.useRealTimers()
    }
  })

  it('backs off confirmed absence per session, then discovers a workbench after expiry', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    try {
      getWorkbenchForSessionMock.mockRejectedValue(absentWorkbench())
      await useTeamStore.getState().fetchTeamForSession('lead-session')
      now.mockReturnValue(60_999)
      await useTeamStore.getState().fetchTeamForSession('lead-session')
      expect(getWorkbenchForSessionMock).toHaveBeenCalledTimes(1)
      getWorkbenchForSessionMock.mockRejectedValueOnce(absentWorkbench('other-session'))
      await useTeamStore.getState().fetchTeamForSession('other-session')
      expect(getWorkbenchForSessionMock).toHaveBeenCalledTimes(2)
      const snapshot = workbench('new-v1', 'in_progress')
      getWorkbenchForSessionMock.mockResolvedValue({
        sessionId: 'lead-session', teamName: 'team-workbench', source: 'live', snapshots: [snapshot],
      })
      now.mockReturnValue(61_000)
      await useTeamStore.getState().fetchTeamForSession('lead-session')
      expect(getWorkbenchForSessionMock).toHaveBeenCalledTimes(3)
      expect(useTeamStore.getState().workbenchesBySession['lead-session']?.snapshots).toEqual([snapshot])
      now.mockReturnValue(66_000)
      await useTeamStore.getState().fetchTeamForSession('lead-session')
      expect(getWorkbenchForSessionMock).toHaveBeenCalledTimes(4)
    } finally {
      now.mockRestore()
    }
  })

  it.each([
    new ApiError(500, { error: 'INTERNAL_ERROR', message: 'unavailable' }),
    new ApiError(404, { error: 'NOT_FOUND', message: 'Unknown API route' }),
    new ApiError(404, { error: 'NOT_FOUND', message: 'No Agent Teams workbench for session: other-session' }),
    new ApiError(403, { error: 'FORBIDDEN', message: 'denied' }),
    new TypeError('Failed to fetch'),
    new Error('Request timed out after 120s'),
  ])('does not cache a discovery failure as absence: %s', async (error) => {
    getWorkbenchForSessionMock.mockRejectedValueOnce(error).mockResolvedValueOnce({
      sessionId: 'lead-session', teamName: 'team-workbench', source: 'live',
      snapshots: [workbench('v1', 'pending')],
    })
    await useTeamStore.getState().fetchTeamForSession('lead-session')
    await useTeamStore.getState().fetchTeamForSession('lead-session')
    expect(getWorkbenchForSessionMock).toHaveBeenCalledTimes(2)
    expect(useTeamStore.getState().teamNameBySession['lead-session']).toBe('team-workbench')
  })

  it('invalidates absence on reconnect, team creation and store reset', async () => {
    getWorkbenchForSessionMock.mockRejectedValue(absentWorkbench())
    await useTeamStore.getState().fetchTeamForSession('lead-session')
    await useTeamStore.getState().fetchTeamForSession('lead-session', { force: true })
    expect(getWorkbenchForSessionMock).toHaveBeenCalledTimes(2)
    getTeamMock.mockRejectedValue(new Error('not ready'))
    getWorkbenchMock.mockRejectedValue(new Error('not ready'))
    useTeamStore.getState().handleTeamCreated('team-workbench', 'lead-session')
    await useTeamStore.getState().fetchTeamForSession('lead-session')
    expect(getWorkbenchForSessionMock).toHaveBeenCalledTimes(3)
    useTeamStore.getState().clearTeam()
    await useTeamStore.getState().fetchTeamForSession('lead-session')
    expect(getWorkbenchForSessionMock).toHaveBeenCalledTimes(4)
  })

  it('clears cached absence when a named workbench update arrives', async () => {
    getWorkbenchForSessionMock.mockRejectedValueOnce(absentWorkbench())
    await useTeamStore.getState().fetchTeamForSession('lead-session')
    getWorkbenchMock.mockResolvedValueOnce(workbench('v1', 'pending'))
    await useTeamStore.getState().fetchWorkbench('team-workbench')
    getWorkbenchForSessionMock.mockResolvedValueOnce({
      sessionId: 'lead-session', teamName: 'team-workbench', source: 'live',
      snapshots: [workbench('v2', 'completed')],
    })
    await useTeamStore.getState().fetchTeamForSession('lead-session')
    expect(getWorkbenchForSessionMock).toHaveBeenCalledTimes(2)
    expect(useTeamStore.getState().workbenchesBySession['lead-session']?.snapshots.at(-1)?.version).toBe('v2')
  })

  it('does not retain a previous absence when forced discovery fails transiently', async () => {
    getWorkbenchForSessionMock.mockRejectedValueOnce(absentWorkbench())
    await useTeamStore.getState().fetchTeamForSession('lead-session')
    getWorkbenchForSessionMock.mockRejectedValueOnce(new ApiError(500, { message: 'unavailable' }))
    await useTeamStore.getState().fetchTeamForSession('lead-session', { force: true })
    await useTeamStore.getState().fetchTeamForSession('lead-session')
    expect(getWorkbenchForSessionMock).toHaveBeenCalledTimes(3)
  })

  it('does not let a stale missing response suppress discovery after creation or reset', async () => {
    for (const invalidate of [
      () => useTeamStore.getState().handleTeamCreated('team-workbench', 'lead-session'),
      () => useTeamStore.getState().clearTeam(),
    ]) {
      useTeamStore.getState().clearTeam()
      const pending = deferred<never>()
      getWorkbenchForSessionMock.mockReset().mockReturnValueOnce(pending.promise)
      getTeamMock.mockRejectedValue(new Error('not ready'))
      getWorkbenchMock.mockRejectedValue(new Error('not ready'))
      const discovery = useTeamStore.getState().fetchTeamForSession('lead-session')
      invalidate()
      pending.reject(absentWorkbench())
      await discovery
      getWorkbenchForSessionMock.mockResolvedValueOnce({
        sessionId: 'lead-session', teamName: 'team-workbench', source: 'live',
        snapshots: [workbench('v1', 'pending')],
      })
      await useTeamStore.getState().fetchTeamForSession('lead-session')
      expect(getWorkbenchForSessionMock).toHaveBeenCalledTimes(2)
      expect(useTeamStore.getState().teamNameBySession['lead-session']).toBe('team-workbench')
    }
  })

  it('retains native approval identity and truncation through archived and live workbench reads', async () => {
    const snapshot: TeamWorkbenchSnapshot = {
      ...workbench('archived', 'in_progress'),
      native: { state: 'unknown', pendingApprovalIds: ['req-1'] },
      contentTruncated: true, omittedMessageCount: 19,
      messages: [{
        id: 'm', from: 'review', to: 'lead', recipients: ['lead'], kind: 'direct',
        text: 'excerpt', bodyTruncated: true, timestamp: '2026-01-01T00:00:00Z',
      }],
    }
    getWorkbenchForSessionMock.mockResolvedValueOnce({
      sessionId: 'lead-session', teamName: 'team-workbench', snapshots: [snapshot], source: 'archive',
    })
    await useTeamStore.getState().fetchTeamForSession('lead-session', { force: true })
    getWorkbenchMock.mockResolvedValueOnce({ ...snapshot, version: 'live', native: { state: 'running', pendingApprovalIds: [] } })
    await useTeamStore.getState().fetchWorkbench('team-workbench')
    const history = useTeamStore.getState().workbenchesBySession['lead-session']!.snapshots
    expect(history.map(frame => frame.native)).toEqual([snapshot.native, { state: 'running', pendingApprovalIds: [] }])
    for (const frame of history) {
      expect(frame).toMatchObject({ contentTruncated: true, omittedMessageCount: 19, messages: [{ bodyTruncated: true }] })
    }
  })

  it('keeps each member model through the roster read instead of dropping it', async () => {
    const snapshot = workbench('v1', 'in_progress')
    getWorkbenchForSessionMock.mockResolvedValue({
      sessionId: 'lead-session',
      teamName: 'team-workbench',
      snapshots: [{
        ...snapshot,
        team: {
          ...snapshot.team,
          members: [
            { ...snapshot.team.members[0]!, model: 'claude-opus-4-8' },
            // A mapped provider id is not a known family — it must still survive
            // verbatim rather than being normalised away.
            { ...snapshot.team.members[1]!, model: 'qwen3.7-plus[1m]' },
          ],
        },
      }],
      source: 'live',
    })

    await useTeamStore.getState().fetchTeamForSession('lead-session', { force: true })

    const members = useTeamStore.getState()
      .workbenchesBySession['lead-session']?.snapshots.at(-1)?.team.members ?? []
    expect(members.map(member => member.model)).toEqual(['claude-opus-4-8', 'qwen3.7-plus[1m]'])
  })

  it('reports no model rather than inventing one when the roster omits it', async () => {
    const snapshot = workbench('v1', 'in_progress')
    getWorkbenchForSessionMock.mockResolvedValue({
      sessionId: 'lead-session',
      teamName: 'team-workbench',
      snapshots: [snapshot],
      source: 'live',
    })

    await useTeamStore.getState().fetchTeamForSession('lead-session', { force: true })

    const members = useTeamStore.getState()
      .workbenchesBySession['lead-session']?.snapshots.at(-1)?.team.members ?? []
    expect(members.map(member => member.model)).toEqual([undefined, undefined])
  })

  it('keeps unknown watcher identities out of each roster and refreshes authoritative data', () => {
    getTeamMock.mockReturnValue(new Promise(() => {}))
    getWorkbenchMock.mockReturnValue(new Promise(() => {}))
    const snapshot = workbench('v1', 'in_progress')
    const memberSession = memberSessionId('lead@team-workbench')
    useTeamStore.setState({
      activeTeam: snapshot.team,
      memberTeamBySession: {
        [memberSession]: {
          ...snapshot.team,
          members: [snapshot.team.members[0]!],
        },
      },
      workbenchesBySession: {
        'lead-session': {
          teamName: 'team-workbench',
          snapshots: [snapshot],
          loading: false,
          error: null,
        },
      },
    })

    useTeamStore.getState().handleTeamUpdate('team-workbench', [
      {
        agentId: 'worker@team-workbench',
        role: 'worker',
        status: 'completed',
        activity: 'exited',
      },
      { agentId: 'Read@team-workbench', role: 'Read', status: 'running' },
      { agentId: 'TaskCreate@team-workbench', role: 'TaskCreate', status: 'running' },
    ])

    const state = useTeamStore.getState()
    expect(state.activeTeam?.members).toEqual([
      expect.objectContaining({ agentId: 'lead@team-workbench' }),
      expect.objectContaining({
        agentId: 'worker@team-workbench',
        status: 'completed',
        activity: 'exited',
      }),
    ])
    expect(state.memberTeamBySession[memberSession]?.members.map((member) => member.agentId))
      .toEqual(['lead@team-workbench'])
    expect(
      state.workbenchesBySession['lead-session']?.snapshots.at(-1)?.team.members.map(
        (member) => member.agentId,
      ),
    ).toEqual(['lead@team-workbench', 'worker@team-workbench'])
    expect(
      state.workbenchesBySession['lead-session']?.snapshots.at(-1)?.team.members[1],
    ).toMatchObject({ status: 'completed', activity: 'exited' })
    expect(getTeamMock).toHaveBeenCalledWith('team-workbench')
    expect(getWorkbenchMock).toHaveBeenCalledWith('team-workbench')
  })

  it('keeps collecting live snapshots while the user remains on a historical state', async () => {
    getWorkbenchMock
      .mockResolvedValueOnce(workbench('v1', 'pending'))
      .mockResolvedValueOnce(workbench('v2', 'in_progress'))
      .mockResolvedValueOnce(workbench('v3', 'completed'))

    await useTeamStore.getState().fetchWorkbench('team-workbench')
    await useTeamStore.getState().fetchWorkbench('team-workbench')
    useTeamStore.getState().setWorkbenchHistoryIndex('lead-session', 0)
    useTeamStore.getState().handleTeamWorkbenchUpdated('team-workbench')
    await vi.waitFor(() => {
      expect(useTeamStore.getState().workbenchesBySession['lead-session']?.snapshots).toHaveLength(3)
    })

    const state = useTeamStore.getState()
    expect(state.workbenchHistoryIndexBySession['lead-session']).toBe(0)
    expect(state.workbenchesBySession['lead-session']?.snapshots.map((entry) => entry.version)).toEqual([
      'v1',
      'v2',
      'v3',
    ])
  })

  it('ignores a stale workbench error after the same team name is recreated', async () => {
    const staleWorkbench = deferred<TeamWorkbenchSnapshot>()
    const recreated = {
      ...workbench('recreated-v1', 'in_progress'),
      team: {
        ...workbench('recreated-v1', 'in_progress').team,
        createdAt: '2026-08-10T00:00:02.000Z',
      },
    }
    getWorkbenchMock
      .mockReturnValueOnce(staleWorkbench.promise)
      .mockResolvedValueOnce(recreated)
    getTeamMock.mockResolvedValue(recreated.team)

    const staleRequest = useTeamStore.getState().fetchWorkbench('team-workbench')
    useTeamStore.getState().handleTeamDeleted('team-workbench', 'lead-session')
    useTeamStore.getState().handleTeamCreated('team-workbench', 'lead-session')
    await vi.waitFor(() => {
      expect(
        useTeamStore.getState().workbenchesBySession['lead-session']?.snapshots.at(-1)?.version,
      ).toBe('recreated-v1')
    })
    staleWorkbench.reject(new Error('stale workbench failed'))
    await staleRequest

    expect(useTeamStore.getState().workbenchesBySession['lead-session']).toMatchObject({
      error: null,
      loading: false,
      snapshots: [expect.objectContaining({ version: 'recreated-v1' })],
    })
  })

  it('deduplicates unchanged snapshots and appends a durable disbanded tombstone', async () => {
    getWorkbenchMock
      .mockResolvedValueOnce(workbench('v1', 'completed'))
      .mockResolvedValueOnce(workbench('v1', 'completed'))

    await useTeamStore.getState().fetchWorkbench('team-workbench')
    await useTeamStore.getState().fetchWorkbench('team-workbench')
    expect(useTeamStore.getState().workbenchesBySession['lead-session']?.snapshots).toHaveLength(1)

    useTeamStore.getState().handleTeamDeleted('team-workbench')
    const snapshots = useTeamStore.getState().workbenchesBySession['lead-session']?.snapshots ?? []
    expect(snapshots).toHaveLength(2)
    expect(snapshots[1]).toMatchObject({
      version: 'v1:deleted',
      team: {
        members: [
          expect.objectContaining({ status: 'completed' }),
          expect.objectContaining({ status: 'completed' }),
        ],
      },
    })
    expect(snapshots[1]?.deletedAt).toBeTruthy()
  })

  it('discovers a newer same-name incarnation past a cached tombstone', async () => {
    getWorkbenchMock.mockResolvedValueOnce(workbench('old-v1', 'completed'))
    await useTeamStore.getState().fetchWorkbench('team-workbench')
    useTeamStore.getState().handleTeamDeleted('team-workbench', 'lead-session')
    expect(
      useTeamStore.getState().workbenchesBySession['lead-session']?.snapshots.at(-1)?.deletedAt,
    ).toBeTruthy()

    const discovery = deferred<{
      sessionId: string
      teamName: string
      source: 'live'
      snapshots: TeamWorkbenchSnapshot[]
    }>()
    getWorkbenchForSessionMock.mockReturnValue(discovery.promise)
    const pendingDiscovery = useTeamStore.getState().fetchTeamForSession('lead-session')

    expect(getWorkbenchForSessionMock).toHaveBeenCalledWith('lead-session')

    const recreated = {
      ...workbench('new-v1', 'in_progress'),
      team: {
        ...workbench('new-v1', 'in_progress').team,
        createdAt: new Date(Date.now() + 1_000).toISOString(),
      },
    }
    discovery.resolve({
      sessionId: 'lead-session',
      teamName: 'team-workbench',
      source: 'live',
      snapshots: [recreated],
    })
    await pendingDiscovery

    const state = useTeamStore.getState()
    expect(state.workbenchesBySession['lead-session']?.snapshots).toEqual([recreated])
    expect(state.teamNameBySession['lead-session']).toBe('team-workbench')
    expect(state.activeTeam?.createdAt).toBe(recreated.team.createdAt)
  })

  it('restores an archived workbench by lead session without changing tabs', async () => {
    const archived = {
      ...workbench('v9', 'completed'),
      deletedAt: '2026-08-08T00:10:00.000Z',
    }
    getWorkbenchForSessionMock.mockResolvedValue({
      sessionId: 'lead-session',
      teamName: 'team-workbench',
      source: 'archive',
      snapshots: [archived],
    })

    await useTeamStore.getState().fetchTeamForSession('lead-session')

    const state = useTeamStore.getState()
    expect(getWorkbenchForSessionMock).toHaveBeenCalledWith('lead-session')
    expect(state.workbenchesBySession['lead-session']).toMatchObject({
      teamName: 'team-workbench',
      snapshots: [expect.objectContaining({ version: 'v9', deletedAt: archived.deletedAt })],
    })
    expect(state.activeTeam?.name).toBe('team-workbench')
    expect(useTabStore.getState().tabs.some((tab) => tab.type === 'team')).toBe(false)
  })

  it('forces durable discovery after a reconnect even with a cached live workbench', async () => {
    const oldSnapshot = {
      ...workbench('old-live', 'in_progress'),
      team: {
        ...workbench('old-live', 'in_progress').team,
        incarnationId: 'old-live-incarnation',
        createdAt: '2026-08-10T00:00:00.000Z',
      },
    }
    const newSnapshot = {
      ...workbench('new-live', 'in_progress'),
      team: {
        ...workbench('new-live', 'in_progress').team,
        incarnationId: 'new-live-incarnation',
        createdAt: '2026-08-10T00:01:00.000Z',
      },
    }
    getWorkbenchForSessionMock
      .mockResolvedValueOnce({
        sessionId: 'lead-session',
        teamName: 'team-workbench',
        incarnationId: 'old-live-incarnation',
        source: 'live',
        snapshots: [oldSnapshot],
      })
      .mockResolvedValueOnce({
        sessionId: 'lead-session',
        teamName: 'team-workbench',
        incarnationId: 'new-live-incarnation',
        source: 'live',
        snapshots: [newSnapshot],
      })

    await useTeamStore.getState().fetchTeamForSession('lead-session')
    const oldMemberSessionId = memberSessionId(
      'worker@team-workbench',
      'old-live-incarnation',
    )
    getMemberTranscriptMock.mockResolvedValueOnce({
      messages: [{
        id: 'old-live-member-message',
        type: 'assistant',
        content: 'old live member',
        timestamp: '2026-08-10T00:00:10.000Z',
      }],
    })
    const oldMember = oldSnapshot.team.members.find(
      (member) => member.agentId === 'worker@team-workbench',
    )!
    useTeamStore.getState().openMemberSession(oldMember, oldSnapshot.team, oldSnapshot)
    await useTeamStore.getState().ensureMemberSession(oldMemberSessionId)
    expect(useChatStore.getState().sessions[oldMemberSessionId]).toBeDefined()
    expect(useTabStore.getState().tabs).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: oldMemberSessionId, type: 'team-member' }),
    ]))
    await useTeamStore.getState().fetchTeamForSession('lead-session')
    expect(getWorkbenchForSessionMock).toHaveBeenCalledTimes(1)

    await useTeamStore.getState().fetchTeamForSession('lead-session', { force: true })

    expect(getWorkbenchForSessionMock).toHaveBeenCalledTimes(2)
    expect(
      useTeamStore.getState().workbenchesBySession['lead-session']?.snapshots.at(-1)?.team.incarnationId,
    ).toBe('new-live-incarnation')
    expect(useChatStore.getState().sessions[oldMemberSessionId]).toBeUndefined()
    expect(useTeamStore.getState().memberTeamBySession[oldMemberSessionId]).toBeUndefined()
    expect(useTeamStore.getState().memberSnapshotBySession[oldMemberSessionId]).toBeUndefined()
    expect(useTabStore.getState().tabs.some((tab) => tab.sessionId === oldMemberSessionId)).toBe(false)
  })

  it.each([false, true])('drops a desktop activity lookup that outlives its connection (previous cache: %s)', async cached => {
    const previous = frame(1)
    if (cached) {
      await discover(previous)
      endConnection()
    }
    const response = {
      sessionId: 'lead-session', teamName: previous.team.name, source: 'archive' as const, snapshots: [previous],
    }
    const request = deferred<typeof response>()
    getWorkbenchForSessionMock.mockReturnValueOnce(request.promise)
    const tabs = useTabStore.getState().tabs
    const opening = useTeamStore.getState().openMemberFromActivity('lead-session', previous.team.name, 'worker', 1000)
    expect(getWorkbenchForSessionMock).toHaveBeenLastCalledWith('lead-session', { teamName: previous.team.name, at: 1000 })
    endConnection()
    request.resolve(response)
    expect(await opening).toBe(false)
    expect(useTabStore.getState().tabs).toBe(tabs)
    expect(useTeamStore.getState().memberTeamBySession).toEqual({})
  })

  it('opens same-name Team activity rows in their exact archived incarnations', async () => {
    const teamName = 'reused-activity-team'
    const leadSessionId = 'reused-activity-lead'
    const member = {
      agentId: `reviewer@${teamName}`,
      name: 'reviewer',
      role: 'reviewer',
      status: 'completed' as const,
    }
    const makeTimeline = (incarnationId: string, createdAt: string, taskSubject: string) => ({
      sessionId: leadSessionId,
      teamName,
      incarnationId,
      source: 'archive' as const,
      snapshots: [{
        version: incarnationId,
        generatedAt: createdAt,
        team: {
          name: teamName,
          leadSessionId,
          leadAgentId: `team-lead@${teamName}`,
          incarnationId,
          createdAt,
          members: [member],
        },
        tasks: [{
          id: '1',
          subject: taskSubject,
          description: taskSubject,
          owner: member.agentId,
          status: 'completed' as const,
          blocks: [],
          blockedBy: [],
          taskListId: teamName,
        }],
        messages: [],
      }],
    })
    getWorkbenchForSessionMock
      .mockResolvedValueOnce(makeTimeline(
        'activity-incarnation-a',
        '2026-08-10T00:00:00.000Z',
        'Incarnation A task',
      ))
      .mockResolvedValueOnce(makeTimeline(
        'activity-incarnation-b',
        '2026-08-10T01:00:00.000Z',
        'Incarnation B task',
      ))
    getMemberTranscriptMock.mockResolvedValue({
      messages: [],
      taskNotifications: [],
      ownerAgentIds: [],
    })

    expect(await useTeamStore.getState().openMemberFromActivity(
      leadSessionId,
      teamName,
      'reviewer',
      Date.parse('2026-08-10T00:10:00.000Z'),
    )).toBe(true)
    expect(await useTeamStore.getState().openMemberFromActivity(
      leadSessionId,
      teamName,
      'reviewer',
      Date.parse('2026-08-10T01:10:00.000Z'),
    )).toBe(true)

    expect(getWorkbenchForSessionMock.mock.calls).toEqual([
      [leadSessionId, {
        teamName,
        at: Date.parse('2026-08-10T00:10:00.000Z'),
      }],
      [leadSessionId, {
        teamName,
        at: Date.parse('2026-08-10T01:10:00.000Z'),
      }],
    ])
    const oldSessionId = memberSessionId(member.agentId, 'activity-incarnation-a')
    const newSessionId = memberSessionId(member.agentId, 'activity-incarnation-b')
    expect(useTabStore.getState().tabs).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: oldSessionId, teamIncarnationId: 'activity-incarnation-a' }),
      expect.objectContaining({ sessionId: newSessionId, teamIncarnationId: 'activity-incarnation-b' }),
    ]))
    expect(
      useTeamStore.getState().memberSnapshotBySession[oldSessionId]?.tasks[0]?.subject,
    ).toBe('Incarnation A task')
    expect(
      useTeamStore.getState().memberSnapshotBySession[newSessionId]?.tasks[0]?.subject,
    ).toBe('Incarnation B task')
  })

  it('keeps exact deletion isolated across lead sessions with the same team name', async () => {
    const teamA = {
      name: 'shared-name',
      leadSessionId: 'lead-a',
      incarnationId: 'incarnation-a',
      createdAt: '2026-08-10T00:00:00.000Z',
      members: [{ agentId: 'worker@shared-name', role: 'worker', status: 'running' as const }],
    }
    const teamB = {
      ...teamA,
      leadSessionId: 'lead-b',
      incarnationId: 'incarnation-b',
      createdAt: '2026-08-10T00:01:00.000Z',
    }
    const snapshotFor = (version: string, team: typeof teamA): TeamWorkbenchSnapshot => ({
      version,
      generatedAt: '2026-08-10T00:02:00.000Z',
      team,
      tasks: [],
      messages: [],
    })
    useTeamStore.setState({
      activeTeam: teamB,
      teams: [
        { name: 'shared-name', memberCount: 1, incarnationId: teamB.incarnationId },
      ],
      workbenchesBySession: {
        'lead-a': {
          teamName: 'shared-name',
          snapshots: [snapshotFor('a', teamA)],
          loading: false,
          error: null,
        },
        'lead-b': {
          teamName: 'shared-name',
          snapshots: [snapshotFor('b', teamB)],
          loading: false,
          error: null,
        },
      },
    })

    useTeamStore.getState().handleTeamDeleted(
      'shared-name',
      'lead-a',
      { incarnationId: 'incarnation-a' },
    )

    expect(
      useTeamStore.getState().workbenchesBySession['lead-a']?.snapshots.at(-1)?.deletedAt,
    ).toBeTruthy()
    expect(
      useTeamStore.getState().workbenchesBySession['lead-b']?.snapshots.at(-1)?.deletedAt,
    ).toBeUndefined()
    expect(useTeamStore.getState().activeTeam?.incarnationId).toBe('incarnation-b')
  })

  it('does not resurrect an active team when discovery resolves after deletion', async () => {
    const discovery = deferred<{
      sessionId: string
      teamName: string
      source: 'live'
      snapshots: TeamWorkbenchSnapshot[]
    }>()
    getWorkbenchForSessionMock.mockReturnValue(discovery.promise)

    const pendingDiscovery = useTeamStore.getState().fetchTeamForSession('lead-session')
    useTeamStore.getState().handleTeamDeleted('team-workbench', 'lead-session')
    discovery.resolve({
      sessionId: 'lead-session',
      teamName: 'team-workbench',
      source: 'live',
      snapshots: [workbench('late-v1', 'in_progress')],
    })
    await pendingDiscovery

    const state = useTeamStore.getState()
    expect(state.teamNameBySession['lead-session']).toBeUndefined()
    expect(state.activeTeamStartedAtBySession['lead-session']).toBeUndefined()
    expect(state.workbenchesBySession['lead-session']).toBeUndefined()
    expect(state.activeTeam).toBeNull()
  })

  it('restores a deleted team archive discovered after its live lifecycle ended', async () => {
    useTeamStore.getState().handleTeamDeleted('team-workbench', 'lead-session')
    const archived = {
      ...workbench('archive-v1', 'completed'),
      deletedAt: '2026-08-10T00:10:00.000Z',
    }
    getWorkbenchForSessionMock.mockResolvedValue({
      sessionId: 'lead-session',
      teamName: 'team-workbench',
      source: 'archive',
      snapshots: [archived],
    })

    await useTeamStore.getState().fetchTeamForSession('lead-session')

    const state = useTeamStore.getState()
    expect(state.workbenchesBySession['lead-session']?.snapshots).toEqual([archived])
    expect(state.teamNameBySession['lead-session']).toBeUndefined()
    expect(state.activeTeamStartedAtBySession['lead-session']).toBeUndefined()
  })

  it('accepts a newer same-name incarnation when its create event was missed', async () => {
    useTeamStore.getState().handleTeamDeleted('team-workbench', 'lead-session')
    const recreated = {
      ...workbench('new-v1', 'in_progress'),
      team: {
        ...workbench('new-v1', 'in_progress').team,
        createdAt: new Date(Date.now() + 1_000).toISOString(),
      },
    }
    getWorkbenchForSessionMock.mockResolvedValue({
      sessionId: 'lead-session',
      teamName: 'team-workbench',
      source: 'live',
      snapshots: [recreated],
    })

    await useTeamStore.getState().fetchTeamForSession('lead-session')

    const state = useTeamStore.getState()
    expect(state.workbenchesBySession['lead-session']?.snapshots).toEqual([recreated])
    expect(state.teamNameBySession['lead-session']).toBe('team-workbench')
  })

  it('does not mistake the lead session for the synthetic team-lead conversation', () => {
    useTeamStore.setState({
      activeTeam: {
        name: 'team-workbench',
        leadAgentId: 'lead@team-workbench',
        leadSessionId: 'lead-session',
        members: [{
          agentId: 'lead@team-workbench',
          name: 'lead',
          role: 'lead',
          status: 'completed',
          sessionId: 'lead-session',
        }],
      },
    })

    expect(useTeamStore.getState().getMemberBySessionId('lead-session')).toBeNull()
    expect(
      useTeamStore.getState().getMemberBySessionId('team-member:lead@team-workbench'),
    ).toMatchObject({ agentId: 'lead@team-workbench' })
  })
})

describe('teamStore member recovery states', () => {
  const WORKER_ID = 'worker@team-workbench'
  const retry = { attempt: 2, max: 5, nextAt: 1_790_000_045_000 }

  /** A workbench whose worker carries server-shaped fields, e.g. `status: 'failed'`. */
  function workbenchWithWorker(version: string, worker: Record<string, unknown>): TeamWorkbenchSnapshot {
    const base = workbench(version, 'in_progress')
    return {
      ...base,
      team: {
        ...base.team,
        members: [
          base.team.members[0]!,
          { ...base.team.members[1]!, ...worker } as TeamWorkbenchSnapshot['team']['members'][number],
        ],
      },
    }
  }

  function latestWorker() {
    return useTeamStore.getState().workbenchesBySession['lead-session']?.snapshots.at(-1)
      ?.team.members.find((member) => member.agentId === WORKER_ID)
  }

  beforeEach(() => {
    vi.useRealTimers()
    getMemberTranscriptMock.mockReset()
    getWorkbenchForSessionMock.mockReset()
    getWorkbenchMock.mockReset()
    getTeamMock.mockReset()
    sendMemberMessageMock.mockReset()
    sendMemberMessageMock.mockResolvedValue({ ok: true })
    useTeamStore.getState().clearTeam()
    useChatStore.setState({ sessions: {} })
    useTabStore.setState({ tabs: [], activeTabId: null })
  })

  afterEach(() => {
    useTeamStore.getState().clearTeam()
  })

  it('reads stopped, failed and retrying members from the team roster', async () => {
    getTeamMock.mockResolvedValue({
      name: 'team-recovery',
      leadAgentId: 'lead@team-recovery',
      members: [
        {
          agentId: 'crashed@team-recovery',
          name: 'crashed',
          status: 'failed',
          activity: 'stopped',
          lastError: 'Restart failed: spawn ENOENT',
        },
        {
          agentId: 'retrying@team-recovery',
          name: 'retrying',
          status: 'idle',
          activity: 'idle',
          lastError: 'Provider stream ended without message_stop',
          autoRetry: retry,
        },
        {
          // A malformed record must not invent a failure or a schedule.
          agentId: 'garbled@team-recovery',
          name: 'garbled',
          status: 'idle',
          activity: 'idle',
          lastError: '   ',
          autoRetry: { attempt: '2', max: 5, nextAt: 1 },
        },
      ],
    })

    await useTeamStore.getState().fetchTeamDetail('team-recovery')

    const [crashed, retrying, garbled] = useTeamStore.getState().activeTeam?.members ?? []
    expect(crashed).toMatchObject({
      status: 'error',
      activity: 'stopped',
      lastError: 'Restart failed: spawn ENOENT',
    })
    expect(crashed?.autoRetry).toBeUndefined()
    expect(retrying).toMatchObject({
      status: 'idle',
      activity: 'idle',
      lastError: 'Provider stream ended without message_stop',
      autoRetry: retry,
    })
    expect(garbled?.lastError).toBeUndefined()
    expect(garbled?.autoRetry).toBeUndefined()
  })

  it('carries recovery state through live and archived workbench snapshots', async () => {
    getWorkbenchMock.mockResolvedValue(workbenchWithWorker('v1', {
      status: 'failed',
      activity: 'idle',
      lastError: 'Credit balance is too low',
    }))
    await useTeamStore.getState().fetchWorkbench('team-workbench')
    expect(latestWorker()).toMatchObject({ status: 'error', lastError: 'Credit balance is too low' })

    getWorkbenchForSessionMock.mockResolvedValue({
      sessionId: 'lead-session',
      teamName: 'team-workbench',
      source: 'archive',
      snapshots: [workbenchWithWorker('v2', { status: 'idle', activity: 'stopped', autoRetry: retry })],
    })
    await useTeamStore.getState().fetchTeamForSession('lead-session', { force: true })

    // A snapshot that no longer records the failure has recovered from it.
    expect(latestWorker()).toMatchObject({ status: 'idle', activity: 'stopped', autoRetry: retry })
    expect(latestWorker()?.lastError).toBeUndefined()
  })

  it('applies watcher patches to every view, clearing on null and keeping what was omitted', () => {
    const snapshot = workbench('v1', 'in_progress')
    const memberSession = memberSessionId(WORKER_ID)
    useTeamStore.setState({
      activeTeam: snapshot.team,
      memberTeamBySession: { [memberSession]: snapshot.team },
      workbenchesBySession: {
        'lead-session': { teamName: 'team-workbench', snapshots: [snapshot], loading: false, error: null },
      },
    })
    const workerViews = () => {
      const state = useTeamStore.getState()
      return [
        state.activeTeam,
        state.memberTeamBySession[memberSession],
        state.workbenchesBySession['lead-session']?.snapshots.at(-1)?.team,
      ].map((team) => team?.members.find((member) => member.agentId === WORKER_ID))
    }
    const update = (patch: Partial<TeamMemberStatus>) => useTeamStore.getState().handleTeamUpdate(
      'team-workbench',
      [{ agentId: WORKER_ID, role: 'worker', status: 'idle', ...patch }],
    )

    update({
      status: 'error',
      activity: 'stopped',
      lastError: 'Restart failed: spawn ENOENT',
      autoRetry: null,
    })
    for (const worker of workerViews()) {
      expect(worker).toMatchObject({
        status: 'error',
        activity: 'stopped',
        lastError: 'Restart failed: spawn ENOENT',
      })
      expect(worker?.autoRetry).toBeUndefined()
    }

    update({ activity: 'idle', lastError: 'API Error: 529 overloaded', autoRetry: retry })
    for (const worker of workerViews()) {
      expect(worker).toMatchObject({
        status: 'idle',
        activity: 'idle',
        lastError: 'API Error: 529 overloaded',
        autoRetry: retry,
      })
    }

    // A server that predates the failure fields says nothing about them.
    update({ activity: 'active', status: 'running' })
    for (const worker of workerViews()) {
      expect(worker).toMatchObject({ lastError: 'API Error: 529 overloaded', autoRetry: retry })
    }

    update({ activity: 'idle', lastError: null, autoRetry: null })
    for (const worker of workerViews()) {
      expect(worker?.lastError).toBeUndefined()
      expect(worker?.autoRetry).toBeUndefined()
    }
  })

  it('shows a failed member busy while the turn that brings it back runs', async () => {
    getMemberTranscriptMock.mockResolvedValue({ messages: [] })
    getWorkbenchMock.mockResolvedValueOnce(workbenchWithWorker('v1', {
      status: 'failed',
      activity: 'idle',
      lastError: 'Credit balance is too low',
    }))
    await useTeamStore.getState().fetchWorkbench('team-workbench')
    const sessionId = memberSessionId(WORKER_ID)
    await useTeamStore.getState().refreshMemberSession(sessionId)
    expect(useChatStore.getState().sessions[sessionId]?.chatState).toBe('idle')

    // The runtime keeps the failure on record until the new turn succeeds.
    getWorkbenchMock.mockResolvedValueOnce(workbenchWithWorker('v2', {
      status: 'failed',
      activity: 'active',
      lastError: 'Credit balance is too low',
    }))
    await useTeamStore.getState().fetchWorkbench('team-workbench')
    expect(useChatStore.getState().sessions[sessionId]?.chatState).toBe('thinking')

    getWorkbenchMock.mockResolvedValueOnce(workbenchWithWorker('v3', { status: 'idle', activity: 'idle' }))
    await useTeamStore.getState().fetchWorkbench('team-workbench')
    expect(useChatStore.getState().sessions[sessionId]?.chatState).toBe('idle')
  })

  it('waits for a failed member to answer the message sent to recover it', async () => {
    getMemberTranscriptMock.mockResolvedValue({ messages: [] })
    getWorkbenchMock.mockResolvedValue(workbenchWithWorker('v1', {
      status: 'failed',
      activity: 'idle',
      lastError: 'Credit balance is too low',
    }))
    await useTeamStore.getState().fetchWorkbench('team-workbench')
    const sessionId = memberSessionId(WORKER_ID)
    await useTeamStore.getState().refreshMemberSession(sessionId)
    expect(getMemberTranscriptMock).toHaveBeenCalledTimes(1)

    await useTeamStore.getState().sendMessageToMember(sessionId, 'Credits topped up, please continue')

    expect(sendMemberMessageMock).toHaveBeenCalledWith(
      'team-workbench',
      WORKER_ID,
      'Credits topped up, please continue',
    )
    // The conversation keeps following the transcript, and the failure still
    // on record is the one this message answers, so it does not end the wait.
    expect(getMemberTranscriptMock).toHaveBeenCalledTimes(2)
    expect(useChatStore.getState().sessions[sessionId]?.chatState).toBe('thinking')

    // A different failure since then means the recovery turn failed as well.
    useTeamStore.getState().handleTeamUpdate('team-workbench', [{
      agentId: WORKER_ID,
      role: 'worker',
      status: 'error',
      activity: 'idle',
      lastError: 'API Error: 401 invalid x-api-key',
      autoRetry: null,
    }])
    expect(useChatStore.getState().sessions[sessionId]?.chatState).toBe('idle')
  })

  it('stops waiting for a reply once the member fails after the message', async () => {
    getMemberTranscriptMock.mockResolvedValue({ messages: [] })
    getWorkbenchMock.mockResolvedValue(workbenchWithWorker('v1', { status: 'idle', activity: 'idle' }))
    await useTeamStore.getState().fetchWorkbench('team-workbench')
    const sessionId = memberSessionId(WORKER_ID)
    await useTeamStore.getState().refreshMemberSession(sessionId)

    await useTeamStore.getState().sendMessageToMember(sessionId, 'Please review the API routes')
    expect(useChatStore.getState().sessions[sessionId]?.chatState).toBe('thinking')

    useTeamStore.getState().handleTeamUpdate('team-workbench', [{
      agentId: WORKER_ID,
      role: 'worker',
      status: 'error',
      activity: 'idle',
      lastError: 'Credit balance is too low',
      autoRetry: null,
    }])
    expect(useChatStore.getState().sessions[sessionId]?.chatState).toBe('idle')
  })

  it('stops waiting once a command the member ran shows up, even though it never replies', async () => {
    const timestamp = new Date().toISOString()
    getMemberTranscriptMock.mockResolvedValue({ messages: [] })
    getWorkbenchMock.mockResolvedValue(workbenchWithWorker('v1', { status: 'idle', activity: 'idle' }))
    await useTeamStore.getState().fetchWorkbench('team-workbench')
    const sessionId = memberSessionId(WORKER_ID)
    await useTeamStore.getState().refreshMemberSession(sessionId)

    await useTeamStore.getState().sendMessageToMember(sessionId, '/compact')
    expect(useChatStore.getState().sessions[sessionId]?.chatState).toBe('thinking')

    // What the member's CLI records for /compact: a summary and the command, no reply.
    getMemberTranscriptMock.mockResolvedValue({ messages: [
      { id: 'boundary', type: 'system', content: 'Conversation compacted', timestamp },
      { id: 'summary', type: 'user', content: 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary: reviewed the routes.', timestamp },
      { id: 'command', type: 'user', content: '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>', timestamp },
      { id: 'output', type: 'user', content: '<local-command-stdout>Compacted </local-command-stdout>', timestamp },
    ] })
    await useTeamStore.getState().refreshMemberSession(sessionId)
    expect(useChatStore.getState().sessions[sessionId]?.chatState).toBe('idle')
  })

  it('keeps waiting for the reply to an ordinary message whose prompt already shows', async () => {
    const timestamp = new Date().toISOString()
    getMemberTranscriptMock.mockResolvedValue({ messages: [] })
    getWorkbenchMock.mockResolvedValue(workbenchWithWorker('v1', { status: 'idle', activity: 'idle' }))
    await useTeamStore.getState().fetchWorkbench('team-workbench')
    const sessionId = memberSessionId(WORKER_ID)
    await useTeamStore.getState().refreshMemberSession(sessionId)

    await useTeamStore.getState().sendMessageToMember(sessionId, 'compact the notes please')
    getMemberTranscriptMock.mockResolvedValue({ messages: [
      { id: 'echo', type: 'user', content: 'compact the notes please', timestamp },
    ] })
    await useTeamStore.getState().refreshMemberSession(sessionId)
    expect(useChatStore.getState().sessions[sessionId]?.chatState).toBe('thinking')
  })
})

describe('teamStore execution provider snapshots', () => {
  it('preserves the actual provider and model when hydrating team detail', async () => {
    useTeamStore.getState().clearTeam()
    getTeamMock.mockResolvedValue({
      name: 'provider-snapshot-team',
      members: [{ agentId: 'worker@provider-snapshot-team', name: 'worker', role: 'engineer', status: 'running', model: 'same-model-id', providerId: 'second-provider', providerName: 'Execution provider' }],
    })
    await useTeamStore.getState().fetchTeamDetail('provider-snapshot-team')
    expect(useTeamStore.getState().activeTeam?.members[0]).toMatchObject({
      model: 'same-model-id', providerId: 'second-provider', providerName: 'Execution provider',
    })
  })
})
