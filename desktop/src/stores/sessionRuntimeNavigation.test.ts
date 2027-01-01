import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { providersApi } from '../api/providers'
import { sessionsApi } from '../api/sessions'
import { wsManager } from '../api/websocket'
import * as desktopRuntime from '../lib/desktopRuntime'
import type { RuntimeSelection } from '../types/runtime'
import type { SessionListItem } from '../types/session'
import { createDefaultSessionState, useChatStore } from './chatStore'
import { useCLITaskStore } from './cliTaskStore'
import { useProviderStore } from './providerStore'
import { isPendingRuntime, useSessionRuntimeStore } from './sessionRuntimeStore'
import { useSessionStore } from './sessionStore'
import { useTabStore } from './tabStore'

const sonnet = { providerId: null, modelId: 'claude-sonnet-4-6' }
const opus = { providerId: null, modelId: 'claude-opus-4-8', effortLevel: 'high', claudeFastMode: true } as const
const openAI = { providerId: 'openai-official', modelId: 'gpt-6-sol', openAIFastMode: true }
const customA = { providerId: 'fixture-a', modelId: 'a' }
const customB = { providerId: 'fixture-b', modelId: 'b' }

function row(id: string, { providerId, modelId, ...options }: RuntimeSelection): SessionListItem {
  return {
    id, title: id, messageCount: 1, projectPath: '/project', workDir: '/project', workDirExists: true,
    createdAt: '2026-07-01T00:00:00Z', modifiedAt: '2026-07-01T00:00:00Z',
    runtimeProviderId: providerId, runtimeModelId: modelId, ...options,
  }
}

function list(selection: RuntimeSelection) {
  return { sessions: [row('A', selection), row('B', sonnet)], total: 2 }
}

function open(id: string) {
  const store = useSessionStore.getState()
  store.openHistoricalSession(store.sessions.find(session => session.id === id)!)
  useChatStore.getState().connectToSession(id)
}

async function select(previous: RuntimeSelection, next: RuntimeSelection) {
  vi.mocked(sessionsApi.list).mockResolvedValueOnce(list(previous))
  await useSessionStore.getState().fetchSessions()
  open('A')
  useSessionRuntimeStore.getState().setSelection('A', next)
  useChatStore.getState().setSessionRuntime('A', next)
}

function applied(selection: RuntimeSelection, configVersion = 2) {
  useChatStore.getState().handleServerMessage('A', { type: 'runtime_config_applied', ...selection, configVersion })
}

function returnAndSend(requested: RuntimeSelection, expected: RuntimeSelection) {
  open('B')
  open('A')
  useChatStore.getState().sendMessage('A', 'follow-up')
  expect(vi.mocked(wsManager.send).mock.calls).toEqual([
    ['A', { type: 'set_runtime_config', ...requested }],
    ['A', { type: 'set_runtime_config', ...expected }],
    ['A', { type: 'user_message', content: 'follow-up', attachments: undefined }],
  ])
  expect(useSessionRuntimeStore.getState().selections.A).toEqual(expected)
  expect(JSON.parse(localStorage.getItem('agentmates-session-runtime')!).A).toEqual(expected)
}

describe('desktop sidebar runtime navigation', () => {
  beforeEach(() => {
    vi.spyOn(desktopRuntime, 'isDesktopRuntime').mockReturnValue(true)
    vi.spyOn(sessionsApi, 'list').mockRejectedValue(new Error('Unexpected list request'))
    vi.spyOn(sessionsApi, 'getSlashCommands').mockResolvedValue({ commands: [] })
    vi.spyOn(useCLITaskStore.getState(), 'fetchSessionTasks').mockResolvedValue()
    vi.spyOn(wsManager, 'connect').mockImplementation(() => {})
    vi.spyOn(wsManager, 'onConnectionState').mockImplementation((_, handler) => {
      handler('connected')
      return () => {}
    })
    vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    useChatStore.setState({
      loadHistory: vi.fn(async () => {}),
      sessions: { A: {
        ...createDefaultSessionState(),
        messages: [{ id: 'prior', type: 'user_text', content: 'prior turn', timestamp: 1 }],
      } },
    })
  })

  afterEach(() => {
    for (const id of Object.keys(useChatStore.getState().sessions)) useChatStore.getState().disconnectSession(id)
    useChatStore.setState(useChatStore.getInitialState())
    useTabStore.setState(useTabStore.getInitialState())
    useSessionStore.setState(useSessionStore.getInitialState())
    useSessionRuntimeStore.setState(useSessionRuntimeStore.getInitialState())
    useProviderStore.setState(useProviderStore.getInitialState())
    localStorage.clear()
    vi.restoreAllMocks()
  })

  it.each([
    ['same provider', sonnet, opus],
    ['different provider', customA, customB],
    ['Fast disabled', openAI, { ...openAI, openAIFastMode: false }],
  ] as const)('sends the confirmed selection after A → B → A (%s)', async (_, previous, next) => {
    if (next.providerId === customB.providerId) {
      vi.spyOn(providersApi, 'list').mockResolvedValueOnce({
        activeId: customA.providerId,
        providers: [customA, customB].map(({ providerId, modelId }) => ({
          id: providerId, name: providerId, presetId: 'custom', apiFormat: 'openai_chat',
          apiKey: 'fixture', baseUrl: `https://${providerId}.invalid`,
          models: { main: modelId, haiku: '', sonnet: '', opus: '' },
        })),
      })
      await useProviderStore.getState().fetchProviders()
    }
    await select(previous, next)
    applied(next)
    expect(useChatStore.getState().sessions.A?.runtimeConfigVersion).toBe(2)
    returnAndSend(next, next)
  })

  it('keeps metadata from a delayed list without replaying its runtime on reconnect', async () => {
    await select(sonnet, opus)
    const stale = { ...row('A', openAI), title: 'Renamed', archived: false }
    vi.mocked(sessionsApi.list).mockResolvedValueOnce({ sessions: [stale, row('B', sonnet)], total: 2 })
    const refresh = useSessionStore.getState().fetchSessions()
    applied(opus)
    await refresh
    expect(useSessionStore.getState().sessions.find(session => session.id === 'A')?.title).toBe('Renamed')
    useChatStore.getState().disconnectSession('A', { keepTranscript: true })
    returnAndSend(opus, opus)
  })

  it('uses a newer choice from another window even if a prior receipt arrives last', async () => {
    await select(sonnet, opus)
    applied(opus)
    const remote = { ...opus, claudeFastMode: false }
    applied(remote, 3)
    applied(opus, 2)
    returnAndSend(opus, remote)
  })

  it.each(['confirmed', 'RUNTIME_CONFIG_INVALID', 'CLI_RESTART_FAILED'])(
    'accepts a fresh list after the local switch is settled (%s)',
    async result => {
      await select(sonnet, opus)
      if (result === 'confirmed') applied(opus)
      else useChatStore.getState().handleServerMessage('A', { type: 'error', code: result, message: 'Rejected' })
      vi.mocked(sessionsApi.list).mockResolvedValueOnce(list(openAI))
      await useSessionStore.getState().fetchSessions()
      returnAndSend(opus, openAI)
    },
  )

  it('does not treat a matching cached row as confirmation of a pending choice', async () => {
    await select(sonnet, sonnet)
    open('B')
    open('A')
    expect(isPendingRuntime(useSessionRuntimeStore.getState().selections.A)).toBe(true)
  })

  it('keeps an accepted turn without resending it or changing its runtime on navigation', async () => {
    await select(sonnet, opus)
    applied(opus)
    const chat = useChatStore.getState()
    chat.sendMessage('A', 'accepted')
    chat.handleServerMessage('A', { type: 'user_message_replay', content: 'accepted', messageUuid: 'receipt' })
    vi.mocked(wsManager.send).mockClear()
    open('B')
    open('A')
    expect(wsManager.send).not.toHaveBeenCalled()
    expect(useSessionRuntimeStore.getState().selections.A).toEqual(opus)
    expect(chat.getSession('A').messages).toMatchObject([{ id: 'prior' }, { transcriptMessageId: 'receipt' }])
  })

  it('accepts a new project history read after the previous tab and sidebar row were released', async () => {
    await select(sonnet, opus)
    applied(opus)
    useChatStore.getState().disconnectSession('A')
    useTabStore.getState().closeTab('A')
    vi.mocked(sessionsApi.list).mockResolvedValueOnce({ sessions: [row('B', sonnet)], total: 2 })
    await useSessionStore.getState().fetchSessions()
    expect(useSessionStore.getState().sessions.map(item => item.id)).toEqual(['B'])
    vi.spyOn(sessionsApi, 'listProjectHistory').mockResolvedValue({ sessions: [row('A', openAI)], nextCursor: null })
    await useSessionStore.getState().loadMoreProjectSessions('/project')
    expect(useSessionRuntimeStore.getState().selections.A).toEqual(opus)
    returnAndSend(opus, openAI)
  })

  it('hydrates a cold preference on first opening a paged project session', async () => {
    const key = 'agentmates-session-runtime'
    localStorage.setItem(key, JSON.stringify({ A: { ...sonnet, extension: 42 } }))
    vi.resetModules()
    const { useSessionStore: sessions } = await import('./sessionStore')
    const { useSessionRuntimeStore: runtimes } = await import('./sessionRuntimeStore')
    const { sessionsApi: api } = await import('../api/sessions')
    vi.spyOn(api, 'listProjectHistory').mockResolvedValue({ sessions: [row('A', opus)], nextCursor: null })
    await sessions.getState().loadMoreProjectSessions('/project')
    expect(runtimes.getState().selections.A).toMatchObject(sonnet)
    sessions.getState().openHistoricalSession(sessions.getState().sessions[0]!)
    expect(runtimes.getState().selections.A).toEqual(opus)
    expect(JSON.parse(localStorage.getItem(key)!).A).toEqual({ ...opus, extension: 42 })
  })
})
