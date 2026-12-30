// The tab limit closes chat tabs through the same path as the tab strip's own
// close, so these tests drive the real tab, chat and session stores and only
// stub the network edge (session API) and the socket teardown.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const sessionsApiMock = vi.hoisted(() => ({
  delete: vi.fn(() => Promise.resolve()),
  discardPlaceholder: vi.fn(() => Promise.resolve()),
  list: vi.fn(async () => ({ sessions: [] })),
  getSummary: vi.fn(),
}))
vi.mock('../api/sessions', () => ({ sessionsApi: sessionsApiMock }))

import { endConnection } from '../api/connectionLifetime'
import { OPENAI_OFFICIAL_DEFAULT_MODEL_ID, OPENAI_OFFICIAL_PROVIDER_ID } from '../constants/openaiOfficialProvider'
import { createDefaultSessionState, useChatStore, type PerSessionState } from './chatStore'
import { useProviderStore } from './providerStore'
import { useSessionRuntimeStore } from './sessionRuntimeStore'
import { useSessionStore } from './sessionStore'
import { useSettingsStore } from './settingsStore'
import { installSessionTabLimit } from './sessionTabLimit'
import { useTabBehaviorStore } from './tabBehaviorStore'
import { SETTINGS_TAB_ID, useTabStore } from './tabStore'
import { useTeamStore } from './teamStore'
import { useTeamPlanStore, type TeamPlanEntry } from './teamPlanStore'
import { useWorkspaceStore } from './workspaceStore'
import { useSideChatStore } from './sideChatStore'
import * as browserHost from '../lib/workspace/browserHost'
import * as terminalRuntime from '../lib/terminalRuntime'
import { DEFAULT_TAB_BEHAVIOR } from '../lib/tabBehavior'
import * as phone from '../lib/phoneWorkspace'

const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve))
const tabIds = () => useTabStore.getState().tabs.map((tab) => tab.sessionId)

let uninstall: (() => void) | undefined
const disconnectSession = vi.fn(useChatStore.getInitialState().disconnectSession)

function setSession(sessionId: string, patch: Partial<PerSessionState> = {}) {
  useChatStore.setState((state) => ({
    sessions: { ...state.sessions, [sessionId]: { ...createDefaultSessionState(), historyStatus: 'ready', ...patch } },
  }))
}

function placeholder(id: string) {
  return {
    id, title: 'New Session', messageCount: 0, projectPath: '/repo', workDir: '/repo', workDirExists: true,
    createdAt: '2026-10-01T00:00:00.000Z', modifiedAt: '2026-10-01T00:00:00.000Z',
  }
}

function teamEntry(sessionId: string, state: 'draft' | 'review_pending' | 'running'): TeamPlanEntry {
  return {
    plan: {
      schemaVersion: 1, planId: 'plan', sessionId, teamName: 'demo', incarnationId: 'run',
      revision: 1, state, workDir: '/demo', createdAt: 1, updatedAt: 1,
      leaderRuntime: { providerId: 'fixture', modelId: 'demo' }, members: [], tasks: [],
    },
    busy: false, loading: false, error: null, conflict: false,
  }
}

/** Opens chat tabs one after another, each becoming the active tab. */
async function openSessions(...ids: string[]) {
  for (const id of ids) {
    useTabStore.getState().openTab(id, id)
    await flush()
  }
}

beforeEach(() => {
  localStorage.clear()
  sessionsApiMock.delete.mockClear()
  sessionsApiMock.discardPlaceholder.mockClear()
  disconnectSession.mockClear()
  useSessionStore.setState({ sessions: [], activeSessionId: null })
  useTabStore.setState({ tabs: [], activeTabId: null, closedSessionTabs: [] })
  useChatStore.setState({ sessions: {}, disconnectSession } as never)
  useTeamStore.setState({ teamNameBySession: {} } as never)
  useTabBehaviorStore.setState({ behavior: { ...DEFAULT_TAB_BEHAVIOR } })
})

afterEach(() => {
  uninstall?.()
  uninstall = undefined
  useWorkspaceStore.setState({ bySession: {} })
  useTeamPlanStore.setState({ bySession: {} })
  useSessionRuntimeStore.setState({ selections: {} })
  useProviderStore.setState(useProviderStore.getInitialState())
  useSettingsStore.setState(useSettingsStore.getInitialState())
})

describe('session tab limit', () => {
  it('keeps every tab when no limit is set, as before the setting existed', async () => {
    uninstall = installSessionTabLimit()
    await openSessions('a', 'b', 'c', 'd', 'e', 'f', 'g')
    expect(tabIds()).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g'])
  })

  it('closes the tab looked at least recently when a new one goes over the limit', async () => {
    useTabBehaviorStore.getState().setBehavior({ sessionTabLimit: 5 })
    uninstall = installSessionTabLimit()
    await openSessions('a', 'b', 'c', 'd', 'e')
    // Looking at "a" again makes "b" the oldest one.
    useTabStore.getState().setActiveTab('a')
    await openSessions('f')

    expect(tabIds()).toEqual(['a', 'c', 'd', 'e', 'f'])
    expect(useTabStore.getState().activeTabId).toBe('f')
    // Missing metadata is insufficient evidence for automatic cleanup.
    expect(disconnectSession).toHaveBeenCalledWith('b')
    expect(sessionsApiMock.delete).not.toHaveBeenCalled()
    expect(sessionsApiMock.discardPlaceholder).not.toHaveBeenCalled()
    expect(useTabStore.getState().closedSessionTabs.map((tab) => tab.sessionId)).toEqual(['b'])
  })

  it('conditionally discards only the evicted empty placeholder, keeping the draft and active tab', async () => {
    useTabBehaviorStore.getState().setBehavior({ sessionTabLimit: 5 })
    uninstall = installSessionTabLimit()
    await openSessions('draft', 'empty', 'c', 'd', 'e')
    setSession('draft', { composerDraft: { input: 'keep me', attachments: [] } })
    setSession('empty')
    useSessionStore.setState({
      sessions: ['draft', 'empty', 'active'].map(placeholder),
      activeSessionId: 'active',
    })

    await openSessions('active')

    await vi.waitFor(() => expect(useSessionStore.getState().sessions.map(session => session.id)).toEqual(['draft', 'active']))
    expect(tabIds()).toEqual(['draft', 'c', 'd', 'e', 'active'])
    expect(useTabStore.getState().activeTabId).toBe('active')
    expect(useChatStore.getState().sessions.draft?.composerDraft?.input).toBe('keep me')
    expect(disconnectSession.mock.calls).toEqual([['empty']])
    expect(sessionsApiMock.discardPlaceholder.mock.calls).toEqual([['empty']])
    expect(sessionsApiMock.delete).not.toHaveBeenCalled()
  })

  it('keeps a deferred model moved to a background tab when a project switch finishes over the limit', async () => {
    useTabBehaviorStore.getState().setBehavior({ sessionTabLimit: 5 })
    uninstall = installSessionTabLimit()
    await openSessions('b', 'c', 'd', 'e', 'origin')
    for (const id of ['b', 'c', 'd', 'e']) setSession(id, { chatState: 'streaming' })
    setSession('origin', { deferRuntimeConfig: true, isSwitchingProject: true })
    const runtime = useSessionRuntimeStore.getState()
    const choice = { providerId: 'local-provider', modelId: 'chosen-model' }
    runtime.setSelection('origin', choice)
    await openSessions('active')
    expect(tabIds()).toHaveLength(6)

    setSession('b')
    useSessionStore.setState({ sessions: ['origin', 'replacement', 'active'].map(placeholder), activeSessionId: 'active' })
    runtime.moveSelection('origin', 'replacement')
    useChatStore.getState().disconnectSession('origin')
    useTabStore.getState().replaceTabSession('origin', 'replacement')
    setSession('replacement', {
      deferRuntimeConfig: true, historyStatus: 'loading',
      repositoryLaunchDraft: { workDir: '/other', branch: null, useWorktree: false },
    })
    await useSessionStore.getState().deleteSession('origin', 'placeholder')

    expect(tabIds()).toEqual(['c', 'd', 'e', 'replacement', 'active'])
    expect(useTabStore.getState().activeTabId).toBe('active')
    expect(useSessionRuntimeStore.getState().selections).toEqual({ replacement: choice })
    expect(sessionsApiMock.discardPlaceholder.mock.calls).toEqual([['origin']])
    expect(sessionsApiMock.delete).not.toHaveBeenCalled()
  })

  it('protects effort and Fast changes but can evict a pending automatic model default', async () => {
    useProviderStore.setState({ activeId: OPENAI_OFFICIAL_PROVIDER_ID })
    useSettingsStore.setState({ currentModel: null, effortLevel: 'low' })
    useTabBehaviorStore.getState().setBehavior({ sessionTabLimit: 5 })
    uninstall = installSessionTabLimit()
    await openSessions('effort', 'fast', 'automatic', 'd', 'e')
    useSessionStore.setState({ sessions: ['effort', 'fast', 'automatic'].map(placeholder) })
    for (const id of ['effort', 'fast', 'automatic']) setSession(id, { deferRuntimeConfig: true })
    const runtime = useSessionRuntimeStore.getState()
    const model = { providerId: OPENAI_OFFICIAL_PROVIDER_ID, modelId: OPENAI_OFFICIAL_DEFAULT_MODEL_ID }
    runtime.setSelection('effort', { ...model, effortLevel: 'high' })
    runtime.setSelection('fast', { ...model, effortLevel: 'low', openAIFastMode: true })
    runtime.setSelection('automatic', { ...model, effortLevel: 'low' })

    await openSessions('active')

    expect(tabIds()).toEqual(['effort', 'fast', 'd', 'e', 'active'])
    expect(disconnectSession.mock.calls).toEqual([['automatic']])
    await vi.waitFor(() => expect(useSessionStore.getState().sessions.map(row => row.id)).toEqual(['effort', 'fast']))
    expect(sessionsApiMock.discardPlaceholder.mock.calls).toEqual([['automatic']])
    expect(sessionsApiMock.delete).not.toHaveBeenCalled()
  })

  it('drops an eviction scheduled before a connection change and handles the next opening', async () => {
    useTabBehaviorStore.getState().setBehavior({ sessionTabLimit: 5 })
    uninstall = installSessionTabLimit()
    await openSessions('a', 'b', 'c', 'd', 'e')
    useTabStore.getState().openTab('f', 'F')
    endConnection()
    await flush()

    expect(tabIds()).toEqual(['a', 'b', 'c', 'd', 'e', 'f'])
    expect(disconnectSession).not.toHaveBeenCalled()
    expect(sessionsApiMock.discardPlaceholder).not.toHaveBeenCalled()

    await openSessions('g')
    expect(tabIds()).toEqual(['c', 'd', 'e', 'f', 'g'])
  })

  it('does not close anything while the person only switches between tabs', async () => {
    useTabBehaviorStore.getState().setBehavior({ sessionTabLimit: 5 })
    uninstall = installSessionTabLimit()
    await openSessions('a', 'b', 'c', 'd', 'e')
    for (const id of ['a', 'b', 'c', 'd', 'e']) setSession(id, { chatState: 'streaming' })
    await openSessions('f')
    expect(tabIds()).toHaveLength(6)

    // The runs finish and the person moves around: nothing closes behind their back.
    for (const id of ['a', 'b', 'c', 'd', 'e']) setSession(id, { chatState: 'idle' })
    useTabStore.getState().setActiveTab('b')
    useTabStore.getState().setActiveTab('c')
    await flush()
    expect(tabIds()).toHaveLength(6)

    // The next tab they open brings the count back to the limit.
    await openSessions('g')
    expect(tabIds()).toEqual(['b', 'c', 'e', 'f', 'g'])
  })

  it('applies a lowered limit right away, keeping the most recently viewed tabs', async () => {
    uninstall = installSessionTabLimit()
    await openSessions('a', 'b', 'c', 'd', 'e', 'f')
    useTabStore.getState().setActiveTab('b')
    useTabBehaviorStore.getState().setBehavior({ sessionTabLimit: 5 })
    await flush()
    expect(tabIds()).toEqual(['b', 'c', 'd', 'e', 'f'])
  })

  it('protects restored first and follow-up drafts before their chat stores mount', async ({ onTestFinished }) => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    const host = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    onTestFinished(() => { host.mockRestore() })
    workspace.saveSessionDraft('first', { input: 'run', attachments: [], pendingFirstSend: true })
    workspace.saveSessionDraft('follow-up', { input: 'question', attachments: [] })
    useTabBehaviorStore.getState().setBehavior({ sessionTabLimit: 5 })
    uninstall = installSessionTabLimit()
    await openSessions('first', 'follow-up', 'older', 'a', 'b', 'c')
    expect(tabIds()).toEqual(['first', 'follow-up', 'a', 'b', 'c'])
    expect(disconnectSession).toHaveBeenCalledExactlyOnceWith('older')
  })

  it('closes restored tabs that were never looked at first, leftmost first', async () => {
    useTabBehaviorStore.getState().setBehavior({ sessionTabLimit: 5 })
    uninstall = installSessionTabLimit()
    useTabStore.setState({
      tabs: ['r1', 'r2', 'r3', 'r4', 'r5'].map((id) => ({ sessionId: id, title: id, type: 'session', status: 'idle' })),
      activeTabId: 'r5',
    })
    await flush()
    await openSessions('n1', 'n2')
    expect(tabIds()).toEqual(['r3', 'r4', 'r5', 'n1', 'n2'])
  })

  it('does not count settings and other page tabs', async () => {
    useTabBehaviorStore.getState().setBehavior({ sessionTabLimit: 5 })
    uninstall = installSessionTabLimit()
    useTabStore.getState().openTab(SETTINGS_TAB_ID, 'Settings', 'settings')
    await openSessions('a', 'b', 'c', 'd', 'e')
    expect(tabIds()).toEqual([SETTINGS_TAB_ID, 'a', 'b', 'c', 'd', 'e'])
  })

  it.each<[string, Partial<PerSessionState>]>([
    ['a running turn', { chatState: 'streaming' }],
    ['a pending approval', { pendingPermission: { requestId: 'p1' } as never }],
    ['a CLI still running background work', { cliRunState: 'running' }],
    ['a project switch', { isSwitchingProject: true }],
    ['a pending first turn', { isPreparingTurn: true }],
    ['a disconnected CLI input awaiting its receipt', {
      pendingCliInputs: [{ id: 'input', content: 'later', displayContent: 'later', createdAt: 1 }],
    }],
    ['a queue handoff awaiting replay', { pendingQueuedMessageId: 'input' }],
    ['an unfinished queue edit', { queuedEdit: { id: 'input', text: 'keep', mentions: [] } }],
    ['a pending insertion into the draft', { composerInsertion: { text: 'keep', nonce: 1 } }],
    ['a pending native stop', { nativeStopPending: true }],
    ['a reconnect still waiting for its snapshot', { awaitingReconnectSync: true }],
    ['an explicit worktree', { repositoryLaunchDraft: { workDir: '/repo', branch: null, useWorktree: true } }],
    ['an unsent attachment', { composerDraft: { input: '', attachments: [{ id: 'file', type: 'file', name: 'draft' }] } }],
    ['an unsent message in the composer', { composerDraft: { input: 'half a thought', attachments: [] } }],
  ])('keeps a tab with %s and lets the count go over the limit', async (_label, patch) => {
    useTabBehaviorStore.getState().setBehavior({ sessionTabLimit: 5 })
    uninstall = installSessionTabLimit()
    await openSessions('busy', 'b', 'c', 'd', 'e')
    setSession('busy', patch)
    await openSessions('f')
    expect(tabIds()).toEqual(['busy', 'c', 'd', 'e', 'f'])

    // When every other tab is protected too, nothing is forced closed.
    for (const id of ['c', 'd', 'e', 'f']) setSession(id, patch)
    await openSessions('g')
    expect(tabIds()).toEqual(['busy', 'c', 'd', 'e', 'f', 'g'])
  })

  it('keeps an Agent Teams lead and a chat another open tab is a view into', async () => {
    useTabBehaviorStore.getState().setBehavior({ sessionTabLimit: 5 })
    uninstall = installSessionTabLimit()
    await openSessions('lead', 'parent', 'c', 'd', 'e')
    useTeamStore.setState({ teamNameBySession: { lead: 'team-1' } } as never)
    useTabStore.getState().openSubagentTab('parent', 'tool-1', 'SubAgent')
    await openSessions('f')
    expect(tabIds()).toEqual(['lead', 'parent', 'd', 'e', '__subagent__parent__tool-1', 'f'])
  })

  it('keeps live workspace resources when lowering the limit and reclaims an exited terminal', async ({ onTestFinished }) => {
    const closeSide = vi.spyOn(useSideChatStore.getState(), 'close').mockResolvedValue()
    const closeBrowser = vi.spyOn(browserHost, 'releaseWorkspaceBrowserTab').mockImplementation(() => {})
    const destroyTerminal = vi.spyOn(terminalRuntime, 'destroyTerminalRuntime').mockImplementation(() => {})
    onTestFinished(() => {
      closeSide.mockRestore()
      closeBrowser.mockRestore()
      destroyTerminal.mockRestore()
    })
    uninstall = installSessionTabLimit()
    await openSessions('terminal', 'page', 'parent', 'ended', 'free', 'next', 'active')
    const workspace = useWorkspaceStore.getState()
    workspace.openTarget('terminal', { kind: 'terminal', cwd: '/demo' })
    workspace.openTarget('page', { kind: 'browser', url: 'https://example.test/form' })
    workspace.openTarget('parent', { kind: 'side-chat', sideChatId: 'child' })
    workspace.openTarget('ended', { kind: 'terminal', cwd: '/demo' })
    const ended = workspace.getSession('ended').tabs[0]
    if (ended?.kind !== 'terminal') throw new Error('Missing workspace terminal')
    workspace.setTerminalStatus('ended', ended.runtimeId, 'exited')
    useTabBehaviorStore.getState().setBehavior({ sessionTabLimit: 5 })
    await flush()
    expect(tabIds()).toEqual(['terminal', 'page', 'parent', 'next', 'active'])
    expect(closeSide).not.toHaveBeenCalled()
    expect(closeBrowser).not.toHaveBeenCalled()
    expect(destroyTerminal).toHaveBeenCalledExactlyOnceWith(ended.runtimeId)
    expect(workspace.getSession('parent').tabs[0]?.kind).toBe('side-chat')
  })

  it('keeps a running tab, a pending team review and a stop in progress over the limit', async () => {
    uninstall = installSessionTabLimit()
    await openSessions('status', 'review', 'stopping', 'free', 'next', 'last', 'active')
    useTabStore.getState().updateTabStatus('status', 'running')
    useTeamPlanStore.setState({ bySession: { review: teamEntry('review', 'review_pending') } })
    setSession('stopping', { stopTurnId: 'stop-in-progress' })
    useTabBehaviorStore.getState().setBehavior({ sessionTabLimit: 5 })
    await flush()
    expect(tabIds()).toEqual(['status', 'review', 'stopping', 'last', 'active'])
  })

  it('keeps a partial team awaiting approval, a plan edit and a save but can evict a stopped team', async () => {
    uninstall = installSessionTabLimit()
    await openSessions('waiting', 'editing', 'saving', 'stopped', 'free', 'active')
    const member = {
      id: 'worker', sessionId: 'worker-id', name: 'Worker', selectable: false,
      runtime: { providerId: 'fixture', modelId: 'demo' },
    }
    useTeamPlanStore.setState({ bySession: {
      waiting: {
        ...teamEntry('waiting', 'running'),
        control: { revision: 2, state: 'partial', members: [{ ...member, state: 'waiting_approval', requestIds: ['approval'] }] },
      },
      editing: teamEntry('editing', 'draft'),
      saving: { ...teamEntry('saving', 'draft'), busy: true },
      stopped: {
        ...teamEntry('stopped', 'running'),
        control: { revision: 2, state: 'partial', members: [{ ...member, state: 'stopped', requestIds: [] }] },
      },
    } })
    useTeamPlanStore.getState().beginEdit('editing')
    useTeamPlanStore.getState().edit('editing', { tasks: [] })
    useTabBehaviorStore.getState().setBehavior({ sessionTabLimit: 5 })
    await flush()
    expect(tabIds()).toEqual(['waiting', 'editing', 'saving', 'free', 'active'])
    expect(disconnectSession).toHaveBeenCalledExactlyOnceWith('stopped')
  })

  it('rechecks the next tab when an earlier eviction starts work in it', async ({ onTestFinished }) => {
    uninstall = installSessionTabLimit()
    await openSessions('first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'active')
    const unsubscribe = useTabStore.subscribe((state, previous) => {
      if (state.tabs.length === previous.tabs.length - 1 && previous.tabs.length === 7) {
        setSession('second', { chatState: 'streaming' })
      }
    })
    onTestFinished(unsubscribe)
    useTabBehaviorStore.getState().setBehavior({ sessionTabLimit: 5 })
    await flush()
    expect(tabIds()).toEqual(['second', 'fourth', 'fifth', 'sixth', 'active'])
    expect(disconnectSession).not.toHaveBeenCalledWith('second')
  })

  it('retires the rest of an eviction batch when the host changes during the first close', async ({ onTestFinished }) => {
    uninstall = installSessionTabLimit()
    await openSessions('first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'active')
    onTestFinished(useTabStore.subscribe((state, previous) => {
      if (state.tabs.length === 6 && previous.tabs.length === 7) endConnection()
    }))
    useTabBehaviorStore.getState().setBehavior({ sessionTabLimit: 5 })
    await flush()
    expect(disconnectSession.mock.calls).toEqual([['first']])
    expect(tabIds()).toEqual(['second', 'third', 'fourth', 'fifth', 'sixth', 'active'])
  })

  it('keeps a tab that was running when the limit changed even if the first close finishes its work', async ({ onTestFinished }) => {
    uninstall = installSessionTabLimit()
    await openSessions('first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'active')
    setSession('second', { chatState: 'streaming' })
    onTestFinished(useTabStore.subscribe((state, previous) => {
      if (state.tabs.length === 6 && previous.tabs.length === 7) setSession('second')
    }))
    useTabBehaviorStore.getState().setBehavior({ sessionTabLimit: 5 })
    await flush()
    expect(tabIds()).toEqual(['second', 'fourth', 'fifth', 'sixth', 'active'])
    expect(disconnectSession).not.toHaveBeenCalledWith('second')
  })

  it('keeps the viewing order when the limit is installed again, as after a phone-width round trip', async () => {
    useTabBehaviorStore.getState().setBehavior({ sessionTabLimit: 5 })
    uninstall = installSessionTabLimit()
    await openSessions('a', 'b', 'c', 'd', 'e')
    useTabStore.getState().setActiveTab('a')
    uninstall()
    uninstall = installSessionTabLimit()
    await openSessions('f')
    expect(tabIds()).toEqual(['a', 'c', 'd', 'e', 'f'])
  })

  it('stops acting once uninstalled', async () => {
    useTabBehaviorStore.getState().setBehavior({ sessionTabLimit: 5 })
    uninstall = installSessionTabLimit()
    uninstall()
    uninstall = undefined
    await openSessions('a', 'b', 'c', 'd', 'e', 'f')
    expect(tabIds()).toHaveLength(6)
  })
})
