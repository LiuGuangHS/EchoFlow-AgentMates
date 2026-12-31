import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { useWorkspaceChatContextStore } from './workspaceChatContextStore'
import type { WorkspaceEvent } from '../../../src/shared/phoneWorkspace'

const { branchMock, createMock, deleteMock, discardMock, historyMock, batchDeleteMock, listMock, projectHistoryMock, archiveMock, summaryMock, invalidateRecentProjectsCacheMock } = vi.hoisted(() => ({
  branchMock: vi.fn(),
  createMock: vi.fn(),
  deleteMock: vi.fn(),
  discardMock: vi.fn(),
  historyMock: vi.fn(),
  batchDeleteMock: vi.fn(),
  listMock: vi.fn(),
  projectHistoryMock: vi.fn(),
  archiveMock: vi.fn(),
  summaryMock: vi.fn(),
  invalidateRecentProjectsCacheMock: vi.fn(),
}))

vi.mock('../api/sessions', () => ({
  sessionsApi: {
    branch: branchMock,
    create: createMock,
    list: listMock,
    listProjectHistory: projectHistoryMock,
    delete: deleteMock,
    discardPlaceholder: discardMock,
    getHistoryPage: historyMock,
    batchDelete: batchDeleteMock,
    rename: vi.fn(),
    setArchived: archiveMock,
    getSummary: summaryMock,
  },
}))

vi.mock('../lib/recentProjectsCache', () => ({
  invalidateRecentProjectsCache: invalidateRecentProjectsCacheMock,
}))

import { useSessionStore } from './sessionStore'
import { useExpertiseStore } from './expertiseStore'
import { useSessionCliRuntimeStore } from './sessionCliRuntimeStore'
import { useSessionRuntimeStore } from './sessionRuntimeStore'
import { useSettingsStore } from './settingsStore'
import { useTabStore } from './tabStore'
import { ApiError, getBaseUrl, setBaseUrl } from '../api/client'
import { connectionSignal, endConnection } from '../api/connectionLifetime'
import { sessionsApi } from '../api/sessions'
import { wsManager } from '../api/websocket'
import { goMobileHome } from '../components/mobile/mobileNavigation'
import { browserHost } from '../lib/desktopHost/browserHost'
import * as phone from '../lib/phoneWorkspace'

const initialState = useSessionStore.getState()

function phoneWorkspace(postMessage = vi.fn()) {
  const workspace = new phone.PhoneWorkspace({ postMessage })
  const host = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  onTestFinished(() => { host.mockRestore() })
  return workspace
}

function receivePhoneEvent(event: WorkspaceEvent) {
  window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }))
}

async function startPhoneWorkspace(
  snapshot: Pick<Extract<WorkspaceEvent, { type: 'welcome' }>, 'sessionDrafts' | 'queues'> = {},
) {
  const postMessage = vi.fn()
  const workspace = phoneWorkspace(postMessage)
  const started = workspace.start()
  onTestFinished(() => { window.dispatchEvent(new Event('pagehide')) })
  receivePhoneEvent({ type: 'welcome', name: 'Fixture', durableDrafts: true, ...snapshot })
  await started
  return { workspace, postMessage }
}

function makeSession(id: string, modifiedAt: string, title = id) {
  return {
    id,
    title,
    createdAt: modifiedAt,
    modifiedAt,
    messageCount: 1,
    projectPath: '/workspace/project',
    projectRoot: '/workspace/project',
    workDir: '/workspace/project',
    workDirExists: true,
  }
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function makeIndexStatus(
  state: 'off' | 'building' | 'ready' | 'degraded',
  indexed = 0,
  discovered = indexed,
) {
  return {
    mode: state === 'off' ? 'off' as const : 'on' as const,
    state,
    discovered,
    indexed,
    degradedSources: state === 'degraded' ? 1 : 0,
    databaseBytes: 4096,
    walBytes: 0,
    lastUpdatedAt: '2026-07-15T00:00:00.000Z',
    lastErrorCode: state === 'degraded' ? 'source_unreadable' : null,
  }
}

describe('sessionStore', () => {
  beforeEach(() => {
    branchMock.mockReset()
    createMock.mockReset()
    deleteMock.mockReset()
    discardMock.mockReset()
    historyMock.mockReset()
    batchDeleteMock.mockReset()
    listMock.mockReset()
    projectHistoryMock.mockReset()
    archiveMock.mockReset()
    summaryMock.mockReset()
    invalidateRecentProjectsCacheMock.mockReset()
    useSessionStore.setState({
      ...initialState,
      sessions: [],
      activeSessionId: null,
      isLoading: false,
      error: null,
      indexStatus: null,
      selectedSessionIds: new Set(),
    })
    useSettingsStore.setState({ permissionMode: 'default' })
    useTabStore.setState({ tabs: [], activeTabId: null })
    useSessionRuntimeStore.setState({ selections: {} })
  })

  afterEach(() => {
    useSessionStore.setState(initialState)
    useSettingsStore.setState({ permissionMode: 'default' })
    useTabStore.setState({ tabs: [], activeTabId: null })
    useSessionRuntimeStore.setState({ selections: {} })
  })

  describe('expertise', () => {
    beforeEach(() => {
      createMock.mockResolvedValue({ sessionId: 'created' })
      listMock.mockResolvedValue({ sessions: [] })
    })

    afterEach(() => {
      useExpertiseStore.setState(useExpertiseStore.getInitialState(), true)
      useSessionCliRuntimeStore.setState(useSessionCliRuntimeStore.getInitialState(), true)
    })

    it('applies expertise defaults to standard sessions created outside the composer, respecting explicit general and lean', async () => {
      useExpertiseStore.setState({ status: 'ready', preferences: {
        defaults: ['writing'], revision: 1, presets: [], projects: { 'c:/paper': ['research'], '/plain': [] },
      } })
      const create = useSessionStore.getState().createSession
      await create('C:\\Paper\\')
      await create('C:\\Paper\\code', { projectKey: 'c:/paper' })
      await create('/another')
      await create('/plain')
      await create('/another', { expertise: { version: 1, ids: [] } })
      await create('/another', { agentProfile: 'lean' })
      await create('/another', { agentProfile: 'lean', expertise: { version: 1, ids: ['coding'] } })
      useSessionCliRuntimeStore.setState({ defaultRuntime: 'installed' })
      await create('/another')
      // An explicitly bundled session keeps its selection when its placeholder is replaced.
      await create('/another', { expertise: { version: 1, ids: ['research'] } })
      expect(createMock.mock.calls.map(([options]) => options)).toStrictEqual([
        { workDir: 'C:\\Paper\\', expertise: { version: 1, ids: ['research'] } },
        { workDir: 'C:\\Paper\\code', expertise: { version: 1, ids: ['research'] } },
        { workDir: '/another', expertise: { version: 1, ids: ['writing'] } },
        { workDir: '/plain' },
        { workDir: '/another' },
        { workDir: '/another', agentProfile: 'lean' },
        { workDir: '/another', agentProfile: 'lean' },
        { workDir: '/another' },
        { workDir: '/another', expertise: { version: 1, ids: ['research'] } },
      ])
    })

    it('waits for startup expertise when a sidebar or connector launch inherits defaults', async () => {
      const create = useSessionStore.getState().createSession
      useExpertiseStore.setState({ status: 'loading' })
      const project = create('/paper/code', { projectKey: '/paper' })
      const connector = create()
      const lean = create('/lean', { agentProfile: 'lean' })
      const general = create('/plain', { expertise: { version: 1, ids: [] } })
      const earlyCalls = createMock.mock.calls.map(([options]) => options.workDir)
      useExpertiseStore.setState({ status: 'ready', preferences: {
        revision: 1, defaults: ['writing'], projects: { '/paper': ['research'] }, presets: [],
      } })
      await Promise.all([project, connector, lean, general])
      expect(earlyCalls).toEqual(['/lean', '/plain'])
      expect(createMock.mock.calls.map(([options]) => [options.workDir, options.expertise?.ids])).toEqual([
        ['/lean', undefined], ['/plain', undefined], ['/paper/code', ['research']], [undefined, ['writing']],
      ])
    })

    it('uses the default CLI resolved during startup before inheriting expertise', async () => {
      useExpertiseStore.setState({ status: 'loading' })
      const pending = useSessionStore.getState().createSession('/paper')
      expect(createMock).not.toHaveBeenCalled()
      useSessionCliRuntimeStore.setState({ defaultRuntime: 'installed' })
      useExpertiseStore.setState({ status: 'ready', preferences: {
        revision: 1, defaults: ['writing'], projects: {}, presets: [],
      } })
      await pending
      expect(createMock.mock.calls).toStrictEqual([[{ workDir: '/paper' }]])
    })

    it.each(['disabled', 'failed'] as const)('keeps the legacy create request when preferences become %s', async status => {
      useExpertiseStore.setState({ status: 'loading' })
      const pending = useSessionStore.getState().createSession('/paper/code', {
        projectKey: '/paper', permissionMode: 'acceptEdits', repository: { worktree: true },
      })
      useExpertiseStore.setState({ status })
      await pending
      expect(createMock.mock.calls).toStrictEqual([[
        { workDir: '/paper/code', permissionMode: 'acceptEdits', repository: { worktree: true } },
      ]])
    })

    it('cancels a pending expertise launch when the desktop connection changes', async () => {
      useExpertiseStore.setState({ status: 'loading' })
      const pending = useSessionStore.getState().createSession('/paper')
      endConnection()
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      expect(createMock).not.toHaveBeenCalled()
    })

    it('uses the submitted expertise snapshot for recovery and keeps projectKey local', async () => {
      const requestId = '11111111-1111-4111-8111-111111111111'
      useExpertiseStore.setState({ status: 'ready', preferences: {
        revision: 1, defaults: ['writing'], projects: { '/paper': ['research'] }, presets: [],
      } })
      const { createSession } = useSessionStore.getState()
      createMock.mockRejectedValueOnce(new TypeError('Connection lost'))
      await expect(createSession('/paper/code', { projectKey: '/paper', requestId })).rejects.toThrow('Connection lost')
      useExpertiseStore.setState({ status: 'ready', preferences: {
        revision: 2, defaults: ['writing'], projects: { '/paper': ['coding'] }, presets: [],
      } })
      await createSession('/paper/code', {
        requestId, recoverOnly: true, expertise: { version: 1, ids: ['research'] }, projectKey: '/paper',
      })
      const launch = { workDir: '/paper/code', requestId, expertise: { version: 1, ids: ['research'] } }
      expect(createMock.mock.calls).toStrictEqual([[launch], [{ ...launch, recoverOnly: true }]])
    })
  })

  it('makes older team reviews reachable without reading more history, moving the preview boundary or opening a tab', async () => {
    phoneWorkspace()
    const recent = makeSession('00000000-0000-4000-8000-000000000000', '2026-12-29T12:00:00Z')
    const lead = {
      ...makeSession('11111111-0000-4000-8000-000000000000', '2025-01-01T12:00:00Z'),
      runtimeProviderId: 'provider', runtimeModelId: 'lead-model',
    }
    useSessionRuntimeStore.setState({ selections: {
      [lead.id]: { providerId: 'previous', modelId: 'previous-model' },
    } })
    const review = { sessionId: lead.id, planId: 'plan', incarnationId: 'run', revision: 3, session: lead }
    const preview = { sessions: [recent], projects: [{ projectRoot: recent.projectRoot, total: 8 }], total: 8 }
    const store = useSessionStore.getState()
    listMock.mockResolvedValue({ ...preview, teamReviews: [review] })
    await store.fetchSessions()
    expect(useSessionStore.getState().sessions).toEqual([recent, lead])
    expect(useSessionStore.getState().teamReviews).toEqual([review])
    expect(useSessionRuntimeStore.getState().selections[lead.id]).toMatchObject({ providerId: 'provider', modelId: 'lead-model' })
    expect(useSessionStore.getState().recentSessionIds).toEqual(new Set([recent.id]))
    expect(useSessionStore.getState().recentProjectBoundaries[recent.projectRoot]).toEqual({
      beforeId: recent.id, beforeModifiedAt: recent.modifiedAt,
    })
    expect(useSessionStore.getState().activeSessionId).toBeNull()
    expect(useTabStore.getState().tabs).toEqual([])
    expect(listMock).toHaveBeenCalledOnce()
    expect(summaryMock).not.toHaveBeenCalled()
    expect(projectHistoryMock).not.toHaveBeenCalled()
    expect(historyMock).not.toHaveBeenCalled()
    projectHistoryMock.mockResolvedValue({ sessions: [lead], nextCursor: null })
    await store.loadMoreProjectSessions(recent.projectRoot)
    store.releaseProjectHistory(recent.projectRoot)
    expect(useSessionStore.getState().sessions).toEqual([recent, lead])
    listMock.mockResolvedValue(preview)
    await store.fetchSessions()
    expect(useSessionStore.getState().teamReviews).toEqual([])
    expect(useSessionStore.getState().sessions).toEqual([recent])
  })

  it('limits team reviews to reachable ordinary rows and clears them when opening an archive snapshot', async () => {
    phoneWorkspace()
    const lead = makeSession('a0000000-0000-4000-8000-000000000002', '2026-01-01T00:00:00Z')
    const review = { sessionId: lead.id, planId: 'plan', incarnationId: 'run', revision: 3 }
    listMock.mockResolvedValue({
      sessions: [lead], total: 1,
      teamReviews: [
        review,
        { ...review, sessionId: 'member', session: { ...lead, id: 'member' } },
        { ...review, sessionId: 'b0000000-0000-4000-8000-000000000003', session: lead },
        { ...review, sessionId: 'c0000000-0000-4000-8000-000000000004' },
      ],
    })
    const store = useSessionStore.getState()
    await store.fetchSessions()
    expect(useSessionStore.getState().teamReviews).toEqual([review])
    expect(useSessionStore.getState().sessions).toEqual([lead])
    store.hydrateHistoricalSessions([{ ...lead, archived: true }])
    expect(useSessionStore.getState().teamReviews).toEqual([])
    await store.fetchSessions('/new-project')
    expect(useSessionStore.getState().teamReviews).toEqual([])
  })

  it('discards team reviews on archive, deletion and same-id host switches including a late A/B/A response', async () => {
    phoneWorkspace()
    const lead = makeSession('a0000000-0000-4000-8000-000000000001', '2026-01-01T00:00:00Z')
    const review = { sessionId: lead.id, planId: 'plan', incarnationId: 'run', revision: 3 }
    const preview = { sessions: [lead], total: 1, teamReviews: [review] }
    const store = useSessionStore.getState()
    listMock.mockResolvedValue(preview)
    await store.fetchSessions()
    expect(useSessionStore.getState().teamReviews).toEqual([review])
    const late = createDeferred<typeof preview>()
    listMock.mockReturnValueOnce(late.promise)
    const stale = store.fetchSessions()
    endConnection()
    expect(useSessionStore.getState().teamReviews).toEqual([])
    endConnection()
    listMock.mockResolvedValueOnce({ sessions: [lead], total: 1 })
    await store.fetchSessions()
    late.resolve(preview)
    await stale
    expect(useSessionStore.getState().teamReviews).toEqual([])
    await store.fetchSessions()
    archiveMock.mockResolvedValue({ success: true, archived: true })
    listMock.mockResolvedValueOnce({ ...preview, sessions: [], archivedSessionIds: [lead.id], teamReviews: [{ ...review, session: lead }] })
    await store.setSessionArchived(lead.id, true)
    expect(useSessionStore.getState().teamReviews).toEqual([])
    expect(useSessionStore.getState().sessions.some(row => row.id === lead.id && !row.archived)).toBe(false)
    await store.fetchSessions()
    expect(useSessionStore.getState().teamReviews).toEqual([review])
    await store.deleteSession(lead.id)
    expect(useSessionStore.getState().teamReviews).toEqual([])
  })

  it('clears team reviews on desktop disconnect while retaining the project preview and ignoring a late list', async () => {
    vi.stubGlobal('desktopHost', { isDesktop: true })
    onTestFinished(() => { vi.unstubAllGlobals() })
    const lead = makeSession('lead', '2026-12-29T12:00:00Z')
    const review = { sessionId: lead.id, planId: 'plan', incarnationId: 'run', revision: 3 }
    const preview = { sessions: [lead], total: 1, teamReviews: [review] }
    const late = createDeferred<typeof preview>()
    listMock.mockResolvedValueOnce(preview).mockReturnValueOnce(late.promise)
    const store = useSessionStore.getState()
    await store.fetchSessions()
    expect(useSessionStore.getState().teamReviews).toEqual([review])
    const pending = store.fetchSessions()
    endConnection()
    late.resolve(preview)
    await pending
    expect(useSessionStore.getState()).toMatchObject({ sessions: [lead], teamReviews: [], isLoading: false })
  })

  it('removes only confirmed batch deletions from team reviews and rejects stale list results', async () => {
    const first = makeSession('deleted-lead', '2026-12-29T12:00:00Z')
    const other = makeSession('busy-lead', '2026-12-29T11:00:00Z')
    const sessions = [first, other]
    const teamReviews = sessions.map(({ id }) => ({ sessionId: id, planId: id, incarnationId: 'run', revision: 1 }))
    const preview = { sessions, total: 2, teamReviews }
    const late = createDeferred<typeof preview>()
    listMock.mockResolvedValueOnce(preview).mockReturnValueOnce(late.promise)
    batchDeleteMock.mockResolvedValueOnce({
      ok: false, successes: [first.id], failures: [{ sessionId: other.id, message: 'Busy' }],
    })
    const store = useSessionStore.getState()
    await store.fetchSessions()
    const pending = store.fetchSessions()
    await store.deleteSessions([first.id, other.id])
    late.resolve(preview)
    await pending
    expect(useSessionStore.getState()).toMatchObject({ sessions: [other], teamReviews: [teamReviews[1]] })
  })

  it('keeps the runtime checkout through a stale index refresh and honors subsequent removal', async () => {
    const item = makeSession('runtime-worktree', '2026-10-01T00:00:00Z')
    const workDir = '/workspace/project/.claude/worktrees/desktop-main-abc12345'
    useSessionStore.setState({ sessions: [item] })
    const store = useSessionStore.getState()
    store.updateSessionWorkDir(item.id, workDir)
    listMock.mockResolvedValueOnce({ sessions: [item], total: 1 })
    await store.fetchSessions()
    expect(useSessionStore.getState().sessions[0]).toMatchObject({ workDir, projectRoot: item.projectRoot })
    listMock.mockResolvedValueOnce({ sessions: [{ ...item, workDir, workDirExists: false, workspaceState: 'worktree_removed' }], total: 1 })
    await store.fetchSessions()
    expect(useSessionStore.getState().sessions[0]?.workspaceState).toBe('worktree_removed')
  })

  it('archives a loaded session without releasing its open tab or runtime selection, and rejects a stale list', async () => {
    const item = makeSession('archive-open', '2026-10-01T00:00:00Z')
    useSessionStore.getState().openHistoricalSession(item)
    useSessionRuntimeStore.getState().setSelection(item.id, { providerId: 'fixture', modelId: 'test' })
    useSessionStore.setState({ recentSessionIds: new Set([item.id]), projectSessionTotals: { '/workspace/project': 1 } })
    const pending = createDeferred<{ sessions: typeof item[]; total: number }>()
    listMock.mockReturnValueOnce(pending.promise).mockResolvedValue({ sessions: [], total: 0, projects: [{ projectRoot: '/workspace/project', total: 0, archivedTotal: 1 }] })
    const refresh = useSessionStore.getState().fetchSessions()
    archiveMock.mockResolvedValue({ success: true, archived: true })
    await useSessionStore.getState().setSessionArchived(item.id, true)
    pending.resolve({ sessions: [item], total: 1 })
    await refresh
    expect(useSessionStore.getState().sessions.find(s => s.id === item.id)?.archived).toBe(true)
    expect(useSessionStore.getState().recentSessionIds.has(item.id)).toBe(false)
    expect(useSessionStore.getState().projectArchivedTotals['/workspace/project']).toBe(1)
    expect(useTabStore.getState().tabs.some(tab => tab.type === 'session' && tab.sessionId === item.id)).toBe(true)
    expect(useSessionRuntimeStore.getState().selections[item.id]).toEqual({ providerId: 'fixture', modelId: 'test' })
    expect(deleteMock).not.toHaveBeenCalled()
  })

  it('preserves a session on archive rejection and can restore archived metadata', async () => {
    const item = makeSession('archive-restore', '2026-10-01T00:00:00Z')
    useSessionStore.getState().openHistoricalSession(item)
    archiveMock.mockRejectedValueOnce(new ApiError(409, { code: 'SESSION_ACTIVE', message: 'Session is active' }))
    await expect(useSessionStore.getState().setSessionArchived(item.id, true)).rejects.toMatchObject({ status: 409 })
    expect(useSessionStore.getState().sessions[0]?.archived).not.toBe(true)
    useSessionStore.setState({ sessions: [{ ...item, archived: true }] })
    archiveMock.mockResolvedValue({ success: true, archived: false })
    summaryMock.mockResolvedValue({ ...item, archived: true })
    listMock.mockResolvedValue({ sessions: [{ ...item, archived: false }], total: 1 })
    await useSessionStore.getState().setSessionArchived(item.id, false)
    expect(useSessionStore.getState().sessions[0]?.archived).toBe(false)
    expect(archiveMock).toHaveBeenLastCalledWith(item.id, false)
  })

  it('archives a batch with one refresh, keeps refused sessions, and restores the batch together', async () => {
    const first = makeSession('batch-first', '2026-10-03T00:00:00Z')
    const busy = makeSession('batch-busy', '2026-10-02T00:00:00Z')
    const last = makeSession('batch-last', '2026-10-01T00:00:00Z')
    useSessionStore.setState({
      sessions: [first, busy, last],
      recentSessionIds: new Set([first.id, busy.id, last.id]),
      selectedSessionIds: new Set([first.id, busy.id, last.id]),
    })
    archiveMock.mockImplementation(async (id: string, archived: boolean) => {
      if (id === busy.id) throw new ApiError(409, { code: 'SESSION_ACTIVE', message: 'Session is active' })
      return { success: true, archived }
    })
    listMock.mockResolvedValue({ sessions: [busy], total: 1 })

    const archived = await useSessionStore.getState().setSessionsArchived([first.id, busy.id, last.id], true)

    expect(archived.successes).toEqual([first.id, last.id])
    expect(archived.failures).toEqual([{ id: busy.id, error: expect.objectContaining({ status: 409 }) }])
    expect(archiveMock.mock.calls).toEqual([[first.id, true], [busy.id, true], [last.id, true]])
    expect(listMock).toHaveBeenCalledTimes(1)
    const afterArchive = useSessionStore.getState()
    expect(afterArchive.sessions.find(s => s.id === busy.id)?.archived).not.toBe(true)
    expect([...afterArchive.recentSessionIds]).toEqual([busy.id])
    expect([...afterArchive.selectedSessionIds]).toEqual([busy.id])

    listMock.mockClear()
    summaryMock.mockImplementation(async (id: string) => ({ ...(id === first.id ? first : last), archived: true }))
    listMock.mockResolvedValue({ sessions: [first, busy, last], total: 3 })
    const restored = await useSessionStore.getState().setSessionsArchived(archived.successes, false)

    expect(restored).toEqual({ successes: [first.id, last.id], failures: [] })
    expect(listMock).toHaveBeenCalledTimes(1)
    expect(useSessionStore.getState().sessions.filter(s => s.archived).map(s => s.id)).toEqual([])
    expect(useSessionStore.getState().sessions.map(s => s.id)).toEqual(expect.arrayContaining([first.id, busy.id, last.id]))
  })

  it('never sends a restore PATCH to another host after a late desktop archive summary', async () => {
    const { sessionsApi } = await vi.importActual<typeof import('../api/sessions')>('../api/sessions')
    summaryMock.mockImplementation(sessionsApi.getSummary)
    archiveMock.mockImplementation(sessionsApi.setArchived)
    const row = makeSession('shared', '2026-10-01T00:00:00Z', 'Host A')
    const summary = createDeferred<Response>()
    const originalUrl = getBaseUrl()
    const originalHost = window.desktopHost
    listMock.mockResolvedValue({ sessions: [], total: 0 })
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) =>
      options?.method === 'GET' ? summary.promise : Response.json({ success: true, archived: false }))
    try {
      window.desktopHost = { ...browserHost, kind: 'electron', isDesktop: true }
      setBaseUrl('https://a.invalid')
      const restoring = useSessionStore.getState().setSessionArchived(row.id, false)
      setBaseUrl('https://b.invalid')
      useSessionStore.setState({ sessions: [{ ...row, title: 'Host B', archived: true }] })
      const current = useSessionStore.getState()
      summary.resolve(Response.json({ ...row, archived: true }))

      const outcome = await restoring.catch(error => error)
      expect.soft(fetch.mock.calls.map(([url, options]) => [url, options?.method])).toEqual([
        ['https://a.invalid/api/sessions/shared/summary', 'GET'],
      ])
      expect.soft(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
      expect(outcome).toMatchObject({ name: 'AbortError' })
      expect(useSessionStore.getState()).toBe(current)
      expect(listMock).not.toHaveBeenCalled()
    } finally {
      if (originalHost) window.desktopHost = originalHost
      else Reflect.deleteProperty(window, 'desktopHost')
      setBaseUrl(originalUrl)
      fetch.mockRestore()
    }
  })

  it.each(['archive', 'undo'] as const)('stops a batch %s on a host switch after an accepted write', async action => {
    const archived = action === 'archive'
    const ids = ['first', 'shared', 'last']
    const originalUrl = getBaseUrl()
    const { sessionsApi } = await vi.importActual<typeof import('../api/sessions')>('../api/sessions')
    archiveMock.mockImplementation(sessionsApi.setArchived)
    summaryMock.mockImplementation(async (id: string) => makeSession(id, '2026-10-01T00:00:00Z'))
    const current = { ...makeSession('shared', '2026-10-01T00:00:00Z', 'Host B'), archived: !archived }
    listMock.mockResolvedValue({ sessions: [current], total: 1 })
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      if (String(url).endsWith('/shared/archive')) {
        setBaseUrl('https://b.invalid')
        useSessionStore.setState({
          sessions: [current],
          selectedSessionIds: new Set(ids),
          recentSessionIds: new Set(ids),
          isBatchMode: true,
        })
        if (!archived) throw new Error('lost receipt')
      }
      return Response.json({ success: true, archived })
    })
    try {
      setBaseUrl('https://a.invalid')
      const result = await useSessionStore.getState().setSessionsArchived(ids, archived)
      expect.soft(fetch.mock.calls.map(([url, init]) => [url, init?.method, init?.body])).toEqual([
        ['https://a.invalid/api/sessions/first/archive', 'PATCH', JSON.stringify({ archived })],
        ['https://a.invalid/api/sessions/shared/archive', 'PATCH', JSON.stringify({ archived })],
      ])
      expect.soft(result.successes).toEqual([])
      expect.soft(result.failures).toEqual(ids.map(id => ({ id, error: expect.objectContaining({ name: 'AbortError' }) })))
      expect(summaryMock).toHaveBeenCalledTimes(archived ? 0 : 2)
      expect(useSessionStore.getState()).toMatchObject({
        sessions: [current],
        selectedSessionIds: new Set(ids),
        recentSessionIds: new Set(ids),
        isBatchMode: true,
      })
      expect(invalidateRecentProjectsCacheMock).not.toHaveBeenCalled()
      expect(listMock).not.toHaveBeenCalled()
    } finally {
      setBaseUrl(originalUrl)
      fetch.mockRestore()
    }
  })

  it('discards a single archive receipt when the connection returns to the same address', async () => {
    const response = createDeferred<{ success: true; archived: true }>()
    archiveMock.mockReturnValueOnce(response.promise)
    listMock.mockResolvedValue({ sessions: [], total: 0 })
    const originalUrl = getBaseUrl()
    try {
      setBaseUrl('https://a.invalid')
      const saving = useSessionStore.getState().setSessionArchived('shared', true)
      setBaseUrl('https://b.invalid')
      setBaseUrl('https://a.invalid')
      useSessionStore.setState({ sessions: [makeSession('shared', '2026-10-01T00:00:00Z', 'Reconnected')] })
      const current = useSessionStore.getState()
      response.resolve({ success: true, archived: true })
      await expect(saving).rejects.toMatchObject({ name: 'AbortError' })
      expect(archiveMock.mock.calls).toEqual([['shared', true]])
      expect(useSessionStore.getState()).toBe(current)
      expect(invalidateRecentProjectsCacheMock).not.toHaveBeenCalled()
      expect(listMock).not.toHaveBeenCalled()
    } finally {
      setBaseUrl(originalUrl)
    }
  })

  it('skips the archive refresh when a store subscriber switches connections', async () => {
    const session = makeSession('shared', '2026-10-01T00:00:00Z')
    useSessionStore.setState({ sessions: [session] })
    archiveMock.mockResolvedValueOnce({ success: true, archived: true })
    listMock.mockResolvedValue({ sessions: [], total: 0 })
    const unsubscribe = useSessionStore.subscribe((state, previous) => {
      if (state.sessions[0]?.archived && !previous.sessions[0]?.archived) {
        endConnection()
        useSessionStore.setState({ ...initialState, sessions: [session] })
      }
    })
    try {
      const saving = useSessionStore.getState().setSessionArchived(session.id, true)
      const outcome = await saving.catch(error => error)
      expect(listMock).not.toHaveBeenCalled()
      expect(outcome).toMatchObject({ name: 'AbortError' })
      expect(useSessionStore.getState().sessions).toEqual([session])
    } finally {
      unsubscribe()
    }
  })

  it('withholds the archive undo target when the host switches during the final refresh', async () => {
    archiveMock.mockResolvedValueOnce({ success: true, archived: true })
    const current = makeSession('shared', '2026-10-01T00:00:00Z', 'Host B')
    listMock.mockImplementationOnce(async () => {
      endConnection()
      useSessionStore.setState({ ...initialState, sessions: [current] })
      return { sessions: [], total: 0 }
    })
    const result = await useSessionStore.getState().setSessionsArchived([current.id], true)
    expect(result.successes).toEqual([])
    expect(result.failures).toMatchObject([{ id: current.id, error: { name: 'AbortError' } }])
    expect(useSessionStore.getState().sessions).toEqual([current])
    expect(archiveMock).toHaveBeenCalledOnce()
    expect(listMock).toHaveBeenCalledOnce()
  })

  it('refuses a mismatched archive summary before sending a restore', async () => {
    summaryMock.mockResolvedValueOnce(makeSession('other', '2026-10-01T00:00:00Z'))
    archiveMock.mockResolvedValueOnce({ success: true, archived: false })
    listMock.mockResolvedValue({ sessions: [], total: 0 })
    const result = await useSessionStore.getState().setSessionsArchived(['shared'], false)
    expect(archiveMock).not.toHaveBeenCalled()
    expect(result.successes).toEqual([])
    expect(result.failures).toMatchObject([{ id: 'shared' }])
    expect(listMock).not.toHaveBeenCalled()
  })

  it.each([
    { archived: true, receipt: undefined },
    { archived: true, receipt: { success: false } },
    { archived: true, receipt: { success: true, archived: false } },
    { archived: false, receipt: { success: true, archived: true } },
  ])('rejects an unconfirmed archive change to $archived with receipt $receipt', async ({ archived, receipt }) => {
    summaryMock.mockResolvedValueOnce(makeSession('shared', '2026-10-01T00:00:00Z'))
    archiveMock.mockResolvedValueOnce(receipt)
    listMock.mockResolvedValue({ sessions: [], total: 0 })
    const current = useSessionStore.getState()
    await expect(current.setSessionArchived('shared', archived)).rejects.toThrow()
    expect(archiveMock).toHaveBeenCalledOnce()
    expect(useSessionStore.getState()).toBe(current)
    expect(invalidateRecentProjectsCacheMock).not.toHaveBeenCalled()
    expect(listMock).not.toHaveBeenCalled()
  })

  it('does not rename a new host’s session with an accepted response from the previous host', async () => {
    const old = makeSession('shared', '2026-01-01T00:00:00Z', 'Original')
    useSessionStore.setState({ sessions: [old] })
    vi.mocked(sessionsApi.rename).mockResolvedValueOnce({ ok: true })
    const saving = useSessionStore.getState().renameSession(old.id, 'Edited')
    endConnection()
    const current = { ...old, title: 'Another host' }
    useSessionStore.setState({ sessions: [current] })
    await expect(saving).rejects.toMatchObject({ name: 'AbortError' })
    expect(useSessionStore.getState().sessions).toEqual([current])
  })

  it('rejects a single archive success when its batch settles before the connection changes', async () => {
    const setSessionsArchived = vi.fn().mockResolvedValue({ successes: ['shared'], failures: [] })
    useSessionStore.setState({ setSessionsArchived })
    const saving = useSessionStore.getState().setSessionArchived('shared', true)
    endConnection()
    await expect(saving).rejects.toMatchObject({ name: 'AbortError' })
    expect(setSessionsArchived).toHaveBeenCalledExactlyOnceWith(['shared'], true)
  })

  it('refreshes archive flags on cached historical tabs when another client archives or restores them', async () => {
    const item = makeSession('archive-other-client', '2020-01-01T00:00:00Z')
    useSessionStore.getState().openHistoricalSession(item)
    listMock.mockResolvedValueOnce({ sessions: [], total: 0, archivedSessionIds: [item.id] })
    await useSessionStore.getState().fetchSessions()
    expect(useSessionStore.getState().sessions.find(s => s.id === item.id)?.archived).toBe(true)
    listMock.mockResolvedValueOnce({ sessions: [], total: 100, archivedSessionIds: [] })
    await useSessionStore.getState().fetchSessions()
    expect(useSessionStore.getState().sessions.find(s => s.id === item.id)?.archived).toBe(false)
  })

  it('honors an archive browser snapshot while preserving newer cached session metadata', () => {
    const item = makeSession('archive-open-snapshot', '2026-10-01T00:00:00Z', 'Newer local title')
    useSessionStore.setState({ sessions: [item] })
    useSessionStore.getState().openHistoricalSession({ ...item, title: 'Old title', modifiedAt: '2020-01-01T00:00:00Z', archived: true })
    expect(useSessionStore.getState().sessions[0]).toMatchObject({ id: item.id, title: item.title, archived: true })
  })

  it('puts a restored old session back into an expanded project even after its final history page', async () => {
    const root = '/workspace/project'
    const recent = Array.from({ length: 6 }, (_, index) => makeSession(`archive-recent-${index}`, `2026-10-0${index + 1}T00:00:00Z`))
    const old = makeSession('archive-old-last-page', '2020-01-01T00:00:00Z')
    listMock.mockResolvedValue({ sessions: recent, total: 7, projects: [{ projectRoot: root, total: 7 }] })
    projectHistoryMock.mockResolvedValue({ sessions: [old], nextCursor: null })
    archiveMock.mockResolvedValue({ success: true })
    summaryMock.mockResolvedValue({ ...old, archived: true })
    await useSessionStore.getState().fetchSessions()
    await useSessionStore.getState().loadMoreProjectSessions(root)
    await useSessionStore.getState().setSessionArchived(old.id, true)
    expect(useSessionStore.getState().sessions.some(session => session.id === old.id)).toBe(false)
    await useSessionStore.getState().setSessionArchived(old.id, false)
    expect(useSessionStore.getState().sessions.find(session => session.id === old.id)).toMatchObject({ archived: false })
    expect(useSessionStore.getState().projectHistory[root]?.sessionIds.has(old.id)).toBe(true)
    expect(useSessionStore.getState().projectHistory[root]?.hasMore).toBe(false)
  })

  it.each(['summary', 'mutation'])('stops a project archive restore after switching connections during the %s', async stage => {
    const row = { ...makeSession('shared', '2020-01-01T00:00:00.000Z'), archived: true }
    summaryMock.mockResolvedValue(row)
    archiveMock.mockResolvedValue({ success: true })
    listMock.mockResolvedValue({ sessions: [] })
    const restoring = useSessionStore.getState().setSessionsArchived([row.id, 'second'], false)
    if (stage === 'mutation') await Promise.resolve()
    endConnection()
    useSessionStore.setState({ sessions: [row] })
    const result = await restoring
    expect(archiveMock).toHaveBeenCalledTimes(stage === 'summary' ? 0 : 1)
    expect(summaryMock).toHaveBeenCalledOnce()
    expect(listMock).not.toHaveBeenCalled()
    expect(result.failures[0]?.error).toMatchObject({ name: 'AbortError' })
    expect(useSessionStore.getState().sessions).toEqual([row])
  })

  it('returns a new session id before the background refresh completes', async () => {
    createMock.mockResolvedValue({ sessionId: 'session-optimistic-1' })
    listMock.mockImplementation(() => new Promise(() => {}))

    const result = await Promise.race([
      useSessionStore.getState().createSession('D:/workspace/code/myself_code/cc-haha'),
      delay(100).then(() => 'timed-out'),
    ])

    expect(result).toBe('session-optimistic-1')
    expect(useSessionStore.getState().activeSessionId).toBe('session-optimistic-1')
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      id: 'session-optimistic-1',
      title: 'New Session',
      workDir: 'D:/workspace/code/myself_code/cc-haha',
      workDirExists: true,
    })
    expect(invalidateRecentProjectsCacheMock).toHaveBeenCalledOnce()
    expect(createMock).toHaveBeenCalledWith({
      workDir: 'D:/workspace/code/myself_code/cc-haha',
    })
    expect(listMock).toHaveBeenCalledOnce()
  })

  it('forwards the original launch and requestId on explicit recovery after a lost create response', async () => {
    const workDir = '/workspace/repo'
    const launch = {
      requestId: '11111111-1111-4111-8111-111111111111',
      repository: { branch: 'feature/one', worktree: true },
      permissionMode: 'acceptEdits',
      agentProfile: 'lean',
    } as const
    const lost = new TypeError('Connection closed')
    createMock.mockRejectedValueOnce(lost).mockResolvedValueOnce({ sessionId: 'recovered', workDir: '/checkout' })
    listMock.mockImplementation(() => new Promise(() => {}))
    const { createSession } = useSessionStore.getState()
    await expect(createSession(workDir, launch)).rejects.toBe(lost)
    expect(createMock.mock.calls).toEqual([[{ workDir, ...launch }]])
    expect(listMock).not.toHaveBeenCalled()
    expect(useSessionStore.getState()).toMatchObject({ sessions: [], activeSessionId: null })

    useSettingsStore.setState({ permissionMode: 'bypassPermissions' })
    await expect(createSession(workDir, { ...launch, recoverOnly: true })).resolves.toBe('recovered')
    expect(createMock).toHaveBeenCalledTimes(2)
    expect(createMock).toHaveBeenLastCalledWith({ workDir, ...launch, recoverOnly: true })
    expect(useSessionStore.getState()).toMatchObject({
      activeSessionId: 'recovered',
      sessions: [{ id: 'recovered', workDir: '/checkout', permissionMode: 'acceptEdits', agentProfile: 'lean' }],
    })
    expect(listMock).toHaveBeenCalledOnce()
  })

  it('keeps the selected session and original error when create recovery conflicts', async () => {
    const current = makeSession('selected', '2026-10-01T00:00:00Z')
    useSessionStore.setState({ sessions: [current], activeSessionId: current.id })
    const error = new ApiError(409, { message: 'Session creation could not be confirmed' })
    createMock.mockRejectedValue(error)
    const recovery = { requestId: '11111111-1111-4111-8111-111111111111', recoverOnly: true } as const
    await expect(useSessionStore.getState().createSession(undefined, recovery)).rejects.toBe(error)
    expect(createMock.mock.calls).toEqual([[recovery]])
    expect(useSessionStore.getState()).toMatchObject({ sessions: [current], activeSessionId: current.id })
    expect(invalidateRecentProjectsCacheMock).not.toHaveBeenCalled()
    expect(listMock).not.toHaveBeenCalled()
  })

  it('keeps an empty phone receipt unconfirmed and recovers only through the original native launch', async () => {
    const { workspace, postMessage } = await startPhoneWorkspace()
    const transport = vi.spyOn(phone, 'getPhoneTransport').mockReturnValue(workspace)
    onTestFinished(() => { transport.mockRestore() })
    const { sessionsApi } = await vi.importActual<typeof import('../api/sessions')>('../api/sessions')
    createMock.mockImplementation(sessionsApi.create)
    listMock.mockResolvedValue({ sessions: [] })
    const requestId = '11111111-1111-4111-8111-111111111111'
    const sessionId = 'cd62c69b-502d-496c-ad15-c48e9fb18b93'
    const { createSession } = useSessionStore.getState()
    const first = createSession('/repo', { requestId })
    const body = { workDir: '/repo', requestId }
    expect(JSON.parse(postMessage.mock.calls[1]![0])).toEqual({
      type: 'request', method: 'POST', path: '/api/sessions', body, id: 1,
    })
    receivePhoneEvent({ type: 'response', id: 1, status: 204 })
    await expect(first).rejects.toThrow()
    expect(useSessionStore.getState()).toMatchObject({ sessions: [], activeSessionId: null })
    expect(listMock).not.toHaveBeenCalled()
    const recovery = createSession('/repo', { requestId, recoverOnly: true })
    expect(JSON.parse(postMessage.mock.calls[2]![0])).toEqual({
      type: 'request', method: 'POST', path: '/api/sessions/recover-create', body, id: 2,
    })
    receivePhoneEvent({ type: 'response', id: 2, status: 200, body: { sessionId } })
    await expect(recovery).resolves.toBe(sessionId)
    expect(useSessionStore.getState().activeSessionId).toBe(sessionId)
    expect(postMessage).toHaveBeenCalledTimes(3)
    expect(listMock).toHaveBeenCalledOnce()
  })

  it.each([undefined, {}, { sessionId: ' ' }, { sessionId: 2 }, { sessionId: 'invalid/id' }])(
    'keeps the phone draft and selection for an unconfirmed creation receipt %j', async receipt => {
      const workspace = phoneWorkspace()
      const current = makeSession('selected', '2026-10-01T00:00:00Z')
      useSessionStore.setState({ sessions: [current], activeSessionId: current.id })
      const requestId = '11111111-1111-4111-8111-111111111111'
      const draft = { input: 'review', attachments: [], workDir: '/repo', team: false, pendingCreationId: requestId }
      workspace.saveNewDraft(draft)
      createMock.mockResolvedValue(receipt)
      const { createSession } = useSessionStore.getState()
      await expect(createSession('/repo', { requestId })).rejects.toThrow()
      await expect(createSession('/repo', { requestId, recoverOnly: true })).rejects.toThrow()
      expect(workspace.newDraft).toEqual(draft)
      expect(useSessionStore.getState()).toMatchObject({ sessions: [current], activeSessionId: current.id })
      expect(invalidateRecentProjectsCacheMock).not.toHaveBeenCalled()
      expect(listMock).not.toHaveBeenCalled()
      expect(createMock).toHaveBeenCalledTimes(2)
    },
  )

  it.each(['connection', 'workspace'])('ignores an old recovery receipt after replacing the %s', async change => {
    phoneWorkspace()
    const current = makeSession('1a993a0d-c88a-4526-af76-2178a1245cb0', '2026-10-01T00:00:00Z')
    const receipt = createDeferred<{ sessionId: string }>()
    createMock.mockReturnValue(receipt.promise)
    const pending = useSessionStore.getState().createSession('/old', {
      requestId: '11111111-1111-4111-8111-111111111111', recoverOnly: true,
    })
    if (change === 'connection') {
      endConnection()
      endConnection()
    } else {
      vi.mocked(phone.getPhoneWorkspace).mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
    }
    useSessionStore.setState({ sessions: [current], activeSessionId: 'selected' })
    receipt.resolve({ sessionId: current.id })
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(useSessionStore.getState()).toMatchObject({ sessions: [current], activeSessionId: 'selected' })
    expect(invalidateRecentProjectsCacheMock).not.toHaveBeenCalled()
    expect(listMock).not.toHaveBeenCalled()
  })

  it('retains a locally created session until the refreshed list has observed it', async () => {
    const existing = makeSession('session-existing', '2026-05-07T00:00:00.000Z')
    const created = {
      ...makeSession('session-created', '2026-05-07T00:00:01.000Z'),
      messageCount: 0,
      title: 'New Session',
    }
    createMock.mockResolvedValue({ sessionId: created.id, workDir: created.workDir })
    listMock
      .mockResolvedValueOnce({ sessions: [existing], total: 1 })
      .mockResolvedValueOnce({ sessions: [created, existing], total: 2 })
      .mockResolvedValueOnce({ sessions: [existing], total: 1 })

    await useSessionStore.getState().createSession(created.workDir)
    await delay(0)

    expect(useSessionStore.getState().sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: created.id, workDir: created.workDir }),
    ]))

    await useSessionStore.getState().fetchSessions()
    await useSessionStore.getState().fetchSessions()

    expect(useSessionStore.getState().sessions.map((session) => session.id))
      .toEqual([existing.id])
  })

  it.each(['create', 'branch'])('ignores a late %s result after switching away and back to the same id', async kind => {
    const result = createDeferred<{ sessionId: string; workDir: string }>()
    createMock.mockReturnValue(result.promise)
    branchMock.mockReturnValue(result.promise)
    listMock.mockResolvedValue({ sessions: [], total: 0 })
    const store = useSessionStore.getState()
    const creating = kind === 'create' ? store.createSession('/old') : store.branchSession('source', 'turn')
    endConnection()
    endConnection()
    const current = makeSession('reused', '2026-10-01T00:00:00Z')
    useSessionStore.setState({ activeSessionId: 'selected', sessions: [current] })
    result.resolve({ sessionId: current.id, workDir: '/old' })
    await expect(creating).rejects.toMatchObject({ name: 'AbortError' })
    expect(useSessionStore.getState()).toMatchObject({ activeSessionId: 'selected', sessions: [current] })
    expect(invalidateRecentProjectsCacheMock).not.toHaveBeenCalled()
    expect(listMock).not.toHaveBeenCalled()
  })

  it.each(['single', 'batch', 'placeholder'] as const)('ignores a late %s delete after a host change', async mode => {
    const item = makeSession('other-host-' + mode, '2026-05-07T00:00:00.000Z')
    const response = createDeferred<{ ok: true; successes: string[]; failures: [] }>()
    deleteMock.mockReturnValue(response.promise)
    batchDeleteMock.mockReturnValue(response.promise)
    discardMock.mockReturnValue(response.promise)
    const store = useSessionStore.getState()
    const deleting = mode === 'batch' ? store.deleteSessions([item.id])
      : store.deleteSession(item.id, mode === 'placeholder' ? mode : undefined)
    endConnection()
    const current = phoneWorkspace()
    current.saveSessionDraft(item.id, { input: 'other device', attachments: [] })
    useSessionStore.setState({ activeSessionId: item.id, sessions: [item] })
    response.resolve({ ok: true, successes: [item.id], failures: [] })
    await expect(deleting).rejects.toMatchObject({ name: 'AbortError' })
    expect(useSessionStore.getState().activeSessionId).toBe(item.id)
    expect(useSessionStore.getState().sessions).toEqual([item])
    expect(current.getSessionDraft(item.id)?.input).toBe('other device')
    expect(historyMock).not.toHaveBeenCalled()
  })

  it('applies a native deletion once and rejects an earlier sidebar snapshot without deleting again', async () => {
    const workspace = phoneWorkspace()
    const removed = makeSession('removed', '2026-01-01')
    const other = makeSession('other', '2026-01-01')
    const ids = new Set([removed.id, other.id])
    useSessionStore.setState({
      sessions: [removed, other], activeSessionId: other.id, selectedSessionIds: ids, recentSessionIds: ids,
    })
    workspace.saveSessionDraft(removed.id, { input: 'removed draft', attachments: [] })
    workspace.saveSessionDraft(other.id, { input: 'other draft', attachments: [] })
    const response = createDeferred<{ sessions: typeof removed[]; total: number }>()
    listMock.mockReturnValueOnce(response.promise)
    const refresh = useSessionStore.getState().fetchSessions()
    useSessionStore.getState().applySessionDeletion(removed.id)
    response.resolve({ sessions: [removed, other], total: 2 })
    await refresh
    expect(useSessionStore.getState()).toMatchObject({
      sessions: [other], activeSessionId: other.id, selectedSessionIds: new Set([other.id]),
      recentSessionIds: new Set([other.id]), isLoading: false,
    })
    expect(workspace.hasSessionDraft(removed.id)).toBe(false)
    expect(workspace.getSessionDraft(other.id)?.input).toBe('other draft')
    expect(deleteMock).not.toHaveBeenCalled()
    expect(batchDeleteMock).not.toHaveBeenCalled()
    expect(discardMock).not.toHaveBeenCalled()
  })

  it('clears phone drafts and queues only for confirmed single and batch deletions', async () => {
    const workspace = phoneWorkspace()
    const clearSession = vi.spyOn(workspace, 'clearSession')
    onTestFinished(() => { clearSession.mockRestore() })
    for (const id of ['one', 'two', 'three', 'locked']) {
      workspace.saveSessionDraft(id, { input: 'draft', attachments: [] })
      workspace.saveQueue(id, [{ id, content: 'next', displayContent: 'next', createdAt: 1 }])
    }
    const store = useSessionStore.getState()
    deleteMock.mockRejectedValueOnce(new ApiError(409, 'In use'))
    await expect(store.deleteSession('locked')).rejects.toMatchObject({ status: 409 })
    expect(clearSession).not.toHaveBeenCalled()
    const response = createDeferred<{ ok: true }>()
    deleteMock.mockReturnValueOnce(response.promise)
    const removing = store.deleteSession('one')
    expect(clearSession).not.toHaveBeenCalled()
    response.resolve({ ok: true })
    await removing
    batchDeleteMock.mockResolvedValueOnce({
      ok: false, successes: ['two', 'three'], failures: [{ sessionId: 'locked', message: 'In use' }],
    })
    await store.deleteSessions(['two', 'locked', 'three'])
    expect(clearSession.mock.calls).toEqual([['one'], ['two'], ['three']])
    for (const id of ['one', 'two', 'three']) {
      expect(workspace.getSessionDraft(id)).toBeUndefined()
      expect(workspace.getQueue(id)).toBeUndefined()
    }
    expect(workspace.getSessionDraft('locked')?.input).toBe('draft')
    expect(workspace.getQueue('locked')).toMatchObject([{ content: 'next' }])
  })

  it.each(['no layout', 'closed', 'disabled'])('recovers phone first turns in the sidebar without taking focus (%s)', async layout => {
    const workspace = phoneWorkspace()
    const first = makeSession('c07ec981-2011-498f-957e-d6108da3c6e5', '2026-10-01T00:00:00Z')
    const retryId = '63c4ef51-9ed3-4b65-95ad-11bcc900ef03'
    const layoutKey = 'agentmates-open-tabs'
    const behaviorKey = 'agentmates-tab-behavior'
    const previous = localStorage.getItem(layoutKey)
    const behavior = localStorage.getItem(behaviorKey)
    try {
      localStorage.removeItem(layoutKey)
      localStorage.removeItem(behaviorKey)
      if (layout === 'closed') localStorage.setItem(layoutKey, JSON.stringify({ openTabs: [], activeTabId: null }))
      if (layout === 'disabled') {
        localStorage.setItem(behaviorKey, JSON.stringify({ restoreOnLaunch: false }))
        localStorage.setItem(layoutKey, JSON.stringify({ openTabs: [{ sessionId: first.id, title: 'Saved' }], activeTabId: first.id }))
      }
      const originalLayout = localStorage.getItem(layoutKey)
      workspace.saveSessionDraft(first.id, { input: 'pending', attachments: [], pendingFirstSend: true })
      workspace.saveSessionDraft(retryId, { input: 'unsent', attachments: [], retryFirstSend: true })
      workspace.saveSessionDraft('74289606-0f85-441b-af3d-9813c7bdb944', { input: 'ordinary', attachments: [] })
      workspace.saveSessionDraft('invalid-id', { input: 'invalid', attachments: [], pendingFirstSend: true })
      listMock.mockResolvedValue({ sessions: [], total: 0 })
      summaryMock.mockImplementation(async id => {
        if (id === first.id) return first
        throw new ApiError(404, 'No summary')
      })
      historyMock.mockResolvedValue({ messages: [] })
      const store = useSessionStore.getState()
      await useTabStore.getState().restoreTabs()
      await store.fetchSessions()
      await store.fetchSessions()
      expect(useSessionStore.getState().sessions).toMatchObject([first, { id: retryId, messageCount: 0, workDir: null }])
      expect(summaryMock.mock.calls.map(([id]) => id)).toEqual([first.id, retryId])
      expect(historyMock).toHaveBeenCalledExactlyOnceWith(retryId, undefined, { signal: expect.any(AbortSignal) })
      expect(useTabStore.getState()).toMatchObject({ tabs: [], activeTabId: null })
      expect(localStorage.getItem(layoutKey)).toBe(originalLayout)
      const retry = useSessionStore.getState().sessions.find(row => row.id === retryId)!
      store.openHistoricalSession(retry)
      expect(useTabStore.getState().activeTabId).toBe(retryId)
      useTabStore.getState().closeTab(retryId)
      await store.fetchSessions()
      expect(useTabStore.getState().tabs).toEqual([])
      expect(useSessionStore.getState().sessions).toContainEqual(retry)
      workspace.saveSessionDraft(retryId)
      await store.fetchSessions()
      expect(useSessionStore.getState().sessions).toEqual([first])
      expect(createMock).not.toHaveBeenCalled()
    } finally {
      if (previous === null) localStorage.removeItem(layoutKey)
      else localStorage.setItem(layoutKey, previous)
      if (behavior === null) localStorage.removeItem(behaviorKey)
      else localStorage.setItem(behaviorKey, behavior)
    }
  })

  it('restores only a sidebar row for an off-page empty phone session with just a pendingCreationId', async () => {
    const id = 'e232aa83-cc47-4811-9828-93b7cb9cea59'
    const draft = { input: '', pendingCreationId: '11111111-1111-4111-8111-111111111111' }
    const { workspace, postMessage } = await startPhoneWorkspace({
      sessionDrafts: { [id]: { composer: JSON.stringify(draft) } },
    })
    listMock.mockResolvedValue({ sessions: [], total: 0 })
    summaryMock.mockRejectedValue(new ApiError(404, 'Memory only'))
    historyMock.mockResolvedValue({ messages: [], page: { sourceVersion: 'memory' } })

    const { fetchSessions } = useSessionStore.getState()
    await fetchSessions()
    await fetchSessions()
    expect(useSessionStore.getState()).toMatchObject({
      sessions: [{ id, messageCount: 0, workDir: null }],
      historicalSessionIds: new Set([id]), recentSessionIds: new Set(), activeSessionId: null,
    })
    expect(useTabStore.getState()).toMatchObject({ tabs: [], activeTabId: null })
    expect(summaryMock).toHaveBeenCalledExactlyOnceWith(id, { signal: connectionSignal() })
    expect(historyMock).toHaveBeenCalledExactlyOnceWith(id, undefined, { signal: connectionSignal() })
    expect(workspace.getSessionDraft(id)).toMatchObject(draft)
    expect(workspace.getQueue(id)).toBeUndefined()
    expect(postMessage.mock.calls.map(([frame]) => JSON.parse(frame))).toEqual([{ type: 'hello' }])

    workspace.saveSessionDraft(id, { input: 'keep editing', attachments: [], pendingCreationId: undefined })
    await fetchSessions()
    expect(useSessionStore.getState().sessions).toEqual([])
    expect(workspace.getSessionDraft(id)?.input).toBe('keep editing')
    expect(createMock).not.toHaveBeenCalled()
  })

  it('restores a saved phone queue from the welcome event without dispatching it', async () => {
    const session = makeSession('c9f85ab0-b4bd-4194-aa26-52af1f37c245', '2026-10-01T00:00:00Z')
    const queued = { id: 'queued', content: 'next', displayContent: 'next', createdAt: 1 }
    const { workspace, postMessage } = await startPhoneWorkspace({ queues: { [session.id]: JSON.stringify([queued]) } })
    listMock.mockResolvedValue({ sessions: [] })
    summaryMock.mockResolvedValue(session)
    await useSessionStore.getState().fetchSessions()
    expect(useSessionStore.getState()).toMatchObject({ sessions: [session], activeSessionId: null })
    expect(workspace.getQueue(session.id)).toMatchObject([{ ...queued, paused: true }])
    expect(postMessage.mock.calls.map(([frame]) => JSON.parse(frame))).toEqual([{ type: 'hello' }])
    expect(createMock).not.toHaveBeenCalled()
  })

  it.each(['sidebar', 'tab'])('keeps the other reader when the %s yields a shared phone lookup', async cancelled => {
    const id = '87b1351c-e546-4d41-b861-42fb4580b346'
    const workspace = phoneWorkspace()
    workspace.saveSessionDraft(id, {
      input: '', attachments: [], pendingCreationId: '11111111-1111-4111-8111-111111111111',
    })
    const key = 'agentmates-open-tabs'
    const previous = localStorage.getItem(key)
    onTestFinished(() => {
      if (previous === null) localStorage.removeItem(key)
      else localStorage.setItem(key, previous)
      useTabStore.setState({ pendingRestore: null })
    })
    localStorage.setItem(key, JSON.stringify({ openTabs: [{ sessionId: id, title: 'Saved' }], activeTabId: id }))
    listMock.mockResolvedValue({ sessions: [] })
    const summary = createDeferred<void>()
    summaryMock.mockImplementation(async () => {
      await summary.promise
      throw new ApiError(404, 'Memory only')
    })
    historyMock.mockResolvedValue({ messages: [] })
    const sidebar = useSessionStore.getState().fetchSessions()
    const restoring = useTabStore.getState().restoreTabs()
    await Promise.resolve()
    const nextList = createDeferred<{ sessions: [] }>()
    listMock.mockReturnValueOnce(nextList.promise)
    const refresh = cancelled === 'sidebar' ? useSessionStore.getState().fetchSessions() : undefined
    if (cancelled === 'tab') useTabStore.getState().openTab('manual', 'Manual')
    summary.resolve()
    await Promise.all([sidebar, restoring])
    nextList.resolve({ sessions: [] })
    await refresh

    expect(summaryMock).toHaveBeenCalledExactlyOnceWith(id, { signal: connectionSignal() })
    expect(historyMock).toHaveBeenCalledExactlyOnceWith(id, undefined, { signal: connectionSignal() })
    expect(useSessionStore.getState().sessions).toMatchObject([{ id, title: 'Saved', messageCount: 0 }])
    const selected = cancelled === 'sidebar' ? id : 'manual'
    expect(useTabStore.getState()).toMatchObject({ tabs: [{ sessionId: selected }], activeTabId: selected })
    expect(createMock).not.toHaveBeenCalled()
  })

  it('keeps a queued memory-only session reachable without opening it or polling its history again', async () => {
    const workspace = phoneWorkspace()
    const id = 'a5b0c55c-0db8-49f6-b74b-ac2015e1e9ee'
    const archived = 'cc9247e7-1547-4c8d-a248-ef2042cfe050'
    const recent = makeSession('830ac9e1-597f-4380-88a9-92e5fdf65212', '2026-10-01T00:00:00Z')
    const queue = [{ id: 'second', content: 'next', displayContent: 'next', createdAt: 1 }]
    for (const key of [id, archived, recent.id, 'invalid-id']) workspace.saveQueue(key, queue)
    listMock.mockResolvedValue({ sessions: [recent], archivedSessionIds: [archived] })
    summaryMock.mockRejectedValue(new ApiError(404, 'No transcript'))
    historyMock.mockResolvedValue({ messages: [], page: { sourceVersion: 'memory' } })

    const store = useSessionStore.getState()
    await store.fetchSessions()
    await store.fetchSessions()
    expect(useSessionStore.getState().sessions).toMatchObject([recent, { id, messageCount: 0, workDir: null }])
    expect(useSessionStore.getState().recentSessionIds).toEqual(new Set([recent.id]))
    expect(useSessionStore.getState().activeSessionId).toBeNull()
    expect(useTabStore.getState()).toMatchObject({ tabs: [], activeTabId: null })
    expect(workspace.getQueue(id)).toEqual(queue)
    workspace.saveSessionDraft(id, { input: 'still editing', attachments: [] })
    workspace.saveQueue(id, [])
    await store.fetchSessions()
    expect(useSessionStore.getState().sessions).toEqual([recent])
    expect(workspace.getSessionDraft(id)?.input).toBe('still editing')
    expect(summaryMock).toHaveBeenCalledExactlyOnceWith(id, { signal: connectionSignal() })
    expect(historyMock).toHaveBeenCalledExactlyOnceWith(id, undefined, { signal: connectionSignal() })
    expect(createMock).not.toHaveBeenCalled()
  })

  it('stops recovering cleared queues even when ordinary editors remain during a history probe', async () => {
    const workspace = phoneWorkspace()
    const ids = ['d8d89226-5c3d-4958-bf6b-dd9d99c13bc3', '6848b244-719f-4220-bf09-7611714a752b']
    for (const id of ids) {
      workspace.saveSessionDraft(id, { input: 'ordinary', attachments: [] })
      workspace.saveQueue(id, [{ id: 'queued', content: 'next', displayContent: 'next', createdAt: 1 }])
    }
    listMock.mockResolvedValue({ sessions: [] })
    summaryMock.mockRejectedValue(new ApiError(404, 'No summary'))
    historyMock.mockImplementationOnce(async () => {
      for (const id of ids) workspace.saveQueue(id, [])
      return { messages: [] }
    })
    await useSessionStore.getState().fetchSessions()
    expect(summaryMock).toHaveBeenCalledExactlyOnceWith(ids[0], { signal: expect.any(AbortSignal) })
    expect(historyMock).toHaveBeenCalledOnce()
    expect(useSessionStore.getState().sessions).toEqual([])
    expect(useTabStore.getState().tabs).toEqual([])
    expect(createMock).not.toHaveBeenCalled()
  })

  it('isolates a missing or unreachable first draft and retries on the next sidebar refresh', async () => {
    const workspace = phoneWorkspace()
    const current = makeSession('a348b315-3a20-4970-8b16-1155e7a989c4', '2026-10-01T00:00:00Z')
    const missing = [
      '057676c2-3d1f-46d0-bb2c-7f8f816625c1',
      'f54d8798-2fe2-4a5b-9d93-49f6ed787070',
      'c0742734-1f19-40da-a780-164c87762fe7',
    ]
    for (const id of [...missing, current.id]) {
      workspace.saveSessionDraft(id, { input: id, attachments: [], pendingFirstSend: true })
    }
    listMock.mockResolvedValue({ sessions: [current], total: 1 })
    summaryMock.mockRejectedValueOnce(new ApiError(404, 'No summary'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ...current, id: 'different' })
    historyMock.mockRejectedValueOnce(new ApiError(404, 'Gone'))
    await useSessionStore.getState().fetchSessions()
    expect(useSessionStore.getState().sessions).toEqual([current])
    expect(summaryMock.mock.calls.map(([id]) => id)).toEqual(missing)
    expect(historyMock).toHaveBeenCalledTimes(1)
    expect(workspace.recoverableSessionIds()).toHaveLength(4)
    summaryMock.mockImplementation(async id => ({ ...current, id }))
    await useSessionStore.getState().fetchSessions()
    expect(useSessionStore.getState().sessions.map(row => row.id).sort()).toEqual([...missing, current.id].sort())
  })

  it('recovers the original phone id even if the sidebar index fails', async () => {
    const workspace = phoneWorkspace()
    const id = 'c30e96bd-2112-4e27-86ce-0c4d8240c8be'
    workspace.saveSessionDraft(id, { input: 'first', attachments: [], retryFirstSend: true })
    const unavailable = new ApiError(503, 'Index unavailable')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => { log.mockRestore() })
    listMock.mockRejectedValueOnce(unavailable)
    summaryMock.mockRejectedValueOnce(new ApiError(404, 'Memory only'))
    historyMock.mockResolvedValueOnce({ messages: [] })
    await useSessionStore.getState().fetchSessions()
    expect(log).toHaveBeenCalledExactlyOnceWith('[session-list] refresh failed', unavailable)
    expect(useSessionStore.getState().sessions).toMatchObject([{ id, messageCount: 0 }])
    expect(useTabStore.getState().activeTabId).toBeNull()
    expect(createMock).not.toHaveBeenCalled()
  })

  it.each(['switch', 'cleared'])('drops a late sidebar first draft after %s', async reason => {
    const workspace = phoneWorkspace()
    const id = '358dedf0-08cf-47e5-ae54-40a7451940d2'
    workspace.saveSessionDraft(id, { input: 'review', attachments: [], pendingFirstSend: true })
    listMock.mockResolvedValue({ sessions: [], total: 0 })
    const history = createDeferred<{ messages: [] }>()
    summaryMock.mockRejectedValue(new ApiError(404, 'No summary'))
    historyMock.mockReturnValue(history.promise)
    const pending = useSessionStore.getState().fetchSessions()
    await vi.waitFor(() => expect(historyMock).toHaveBeenCalledOnce())
    if (reason === 'switch') {
      endConnection()
      endConnection()
    } else workspace.saveSessionDraft(id)
    history.resolve({ messages: [] })
    await pending
    expect(useSessionStore.getState().sessions).toEqual([])
    expect(useTabStore.getState().tabs).toEqual([])
  })

  it.each(['connection', 'workspace', 'queue'])('stops before a late summary fallback after replacing the %s', async change => {
    const workspace = phoneWorkspace()
    const id = '9822d118-44bb-49dd-9185-fadd9df1105e'
    workspace.saveQueue(id, [{ id: 'queued', content: 'next', displayContent: 'next', createdAt: 1 }])
    listMock.mockResolvedValue({ sessions: [] })
    summaryMock.mockImplementationOnce(async () => {
      if (change === 'connection') endConnection()
      if (change === 'workspace') vi.mocked(phone.getPhoneWorkspace).mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
      if (change === 'queue') workspace.saveQueue(id, [])
      throw new ApiError(404, 'Memory only')
    })
    await useSessionStore.getState().fetchSessions()
    expect(summaryMock).toHaveBeenCalledOnce()
    expect(historyMock).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions).toEqual([])
  })

  it('retains an unlisted memory session after reopening, closing and refreshing again', async () => {
    const id = 'memory-draft'
    createMock.mockResolvedValue({ sessionId: id, workDir: '/project' })
    listMock.mockResolvedValue({ sessions: [], total: 0 })
    await useSessionStore.getState().createSession('/project')
    await delay(0)
    const row = useSessionStore.getState().sessions.find(session => session.id === id)!
    useSessionStore.getState().openHistoricalSession(row)
    useTabStore.getState().closeTab(id)
    await useSessionStore.getState().fetchSessions()
    expect(useSessionStore.getState().sessions.map(session => session.id)).toContain(id)
  })

  it('waits for the old socket and cancels placeholder cleanup on a reconnect', async () => {
    const pendingClose = createDeferred<boolean>()
    const signal = vi.spyOn(wsManager, 'getDisconnectSignal').mockReturnValueOnce(pendingClose.promise)
    try {
      const closing = useSessionStore.getState().deleteSession('socket-1', 'placeholder')
      expect(discardMock).not.toHaveBeenCalled()
      signal.mockReturnValue(false)
      pendingClose.resolve(true)
      await expect(closing).rejects.toMatchObject({ name: 'AbortError' })
      expect(discardMock).not.toHaveBeenCalled()
      expect(historyMock).not.toHaveBeenCalled()
      signal.mockReturnValue(true)
      await useSessionStore.getState().deleteSession('socket-2', 'placeholder')
      expect(discardMock.mock.calls).toEqual([['socket-2']])
    } finally {
      signal.mockRestore()
    }
  })

  it('cancels placeholder cleanup when a phone draft arrives during socket close', async ({ onTestFinished }) => {
    const pending = createDeferred<boolean>()
    const signal = vi.spyOn(wsManager, 'getDisconnectSignal').mockReturnValueOnce(pending.promise)
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    const host = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    onTestFinished(() => {
      signal.mockRestore()
      host.mockRestore()
    })
    const id = 'late-phone-draft'
    const deleting = useSessionStore.getState().deleteSession(id, 'placeholder')
    workspace.saveSessionDraft(id, { input: 'last edit', attachments: [] })
    pending.resolve(true)
    await expect(deleting).rejects.toMatchObject({ name: 'AbortError' })
    expect(discardMock).not.toHaveBeenCalled()
    expect(workspace.getSessionDraft(id)?.input).toBe('last edit')
  })

  it('keeps a newer phone draft when a placeholder deletion receipt arrives late', async ({ onTestFinished }) => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    const host = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    onTestFinished(() => { host.mockRestore() })
    const response = createDeferred<{ ok: true }>()
    discardMock.mockReturnValue(response.promise)
    const id = 'newer-draft'
    const deleting = useSessionStore.getState().deleteSession(id, 'placeholder')
    expect(discardMock).toHaveBeenCalledWith(id)
    workspace.saveSessionDraft(id, { input: 'late edit', attachments: [] })
    response.resolve({ ok: true })
    await deleting
    expect(workspace.getSessionDraft(id)?.input).toBe('late edit')
  })

  it('does not query a replacement host after losing a placeholder response', async () => {
    const id = 'previous-host'
    createMock.mockResolvedValue({ sessionId: id, workDir: '/project' })
    listMock.mockResolvedValue({ sessions: [], total: 0 })
    await useSessionStore.getState().createSession('/project')
    discardMock.mockImplementationOnce(async () => {
      endConnection()
      throw new Error('disconnected')
    })
    await expect(useSessionStore.getState().deleteSession(id, 'placeholder')).rejects.toMatchObject({ name: 'AbortError' })
    expect(historyMock).not.toHaveBeenCalled()
    expect(summaryMock).not.toHaveBeenCalled()
  })

  it.each(['gone', 'present', 'offline'] as const)('reconciles a lost placeholder response when the session is %s', async result => {
    const id = 'lost-placeholder-' + result
    const item = makeSession(id, '2026-05-07T00:00:00.000Z')
    createMock.mockResolvedValue({ sessionId: id, workDir: item.workDir })
    listMock.mockResolvedValue({ sessions: [], total: 0 })
    await useSessionStore.getState().createSession(item.workDir)
    await delay(0)
    const lost = new Error('connection lost')
    discardMock.mockRejectedValue(lost)
    if (result === 'gone') historyMock.mockRejectedValue(new ApiError(404, { error: 'NOT_FOUND' }))
    if (result === 'present') historyMock.mockResolvedValue({ messages: [], page: { sourceVersion: 'memory' } })
    if (result === 'offline') historyMock.mockRejectedValue(new Error('offline'))

    await expect(useSessionStore.getState().deleteSession(id, 'placeholder')).rejects.toBe(lost)
    await useSessionStore.getState().fetchSessions()
    expect(useSessionStore.getState().sessions.map(row => row.id)).toEqual(result === 'gone' ? [] : [id])
    expect(historyMock).toHaveBeenCalledWith(id, undefined, { signal: expect.anything() })
    expect(summaryMock).not.toHaveBeenCalled()
    expect(discardMock).toHaveBeenCalledOnce()
    expect(deleteMock).not.toHaveBeenCalled()
  })

  it('keeps an optimistic local title when a background refresh still returns a placeholder', async () => {
    const refresh = createDeferred<{
      sessions: Array<{
        id: string
        title: string
        createdAt: string
        modifiedAt: string
        messageCount: number
        projectPath: string
        workDir: string | null
        workDirExists: boolean
      }>
      total: number
    }>()
    createMock.mockResolvedValue({ sessionId: 'session-title-1', workDir: '/workspace/project' })
    listMock.mockReturnValue(refresh.promise)

    await useSessionStore.getState().createSession('/workspace/project')
    useSessionStore.getState().updateSessionTitle('session-title-1', '开始优化UI')

    refresh.resolve({
      sessions: [{
        id: 'session-title-1',
        title: 'Untitled Session',
        createdAt: '2026-05-07T00:00:00.000Z',
        modifiedAt: '2026-05-07T00:00:01.000Z',
        messageCount: 0,
        projectPath: '',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      total: 1,
    })
    await refresh.promise
    await delay(0)

    expect(useSessionStore.getState().sessions[0]?.title).toBe('开始优化UI')
  })

  it('applies a collaboration title that arrives before the indexed session row', async () => {
    useSessionStore.getState().updateSessionTitle('session-late-index', '安全相关更新分析')
    listMock.mockResolvedValue({
      sessions: [{
        ...makeSession('session-late-index', '2026-09-22T00:00:01.000Z'),
        title: 'Untitled Session',
      }],
      total: 1,
    })

    await useSessionStore.getState().fetchSessions()

    expect(useSessionStore.getState().sessions[0]?.title).toBe('安全相关更新分析')
  })

  it('keeps phone home through a late sidebar title refresh and the next launch', async () => {
    const workspace = phoneWorkspace()
    const key = 'agentmates-open-tabs'
    const previous = localStorage.getItem(key)
    onTestFinished(() => {
      if (previous === null) localStorage.removeItem(key)
      else localStorage.setItem(key, previous)
    })
    const row = {
      ...makeSession('68340df5-b993-4578-8b4a-ae7c8b4458ad', '2026-12-29T01:00:00Z', 'Updated'),
      messageCount: 0,
    }
    workspace.saveSessionDraft(row.id, { input: 'pending', attachments: [], pendingFirstSend: true })
    useTabStore.getState().openTab(row.id, 'New Session')
    const updated = { sessions: [row], total: 1 }
    const request = createDeferred<typeof updated>()
    listMock.mockReturnValueOnce(request.promise)
    const refreshing = useSessionStore.getState().fetchSessions()
    goMobileHome()
    request.resolve(updated)
    await refreshing

    expect(useTabStore.getState()).toMatchObject({ activeTabId: null, tabs: [{ title: row.title }] })
    expect(useSessionStore.getState().activeSessionId).toBeNull()
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
      activeTabId: null, openTabs: [{ sessionId: row.id, title: row.title }],
    })
    useTabStore.setState(useTabStore.getInitialState())
    useSessionStore.setState(initialState)
    listMock.mockResolvedValueOnce(updated)
    await useTabStore.getState().restoreTabs()
    expect(useTabStore.getState()).toMatchObject({ activeTabId: null, tabs: [{ sessionId: row.id, title: row.title }] })
    expect(useSessionStore.getState().activeSessionId).toBeNull()
    expect(workspace.getPendingFirstDraft(row.id)?.input).toBe('pending')
    expect(createMock).not.toHaveBeenCalled()
  })

  it('syncs refreshed session titles into already-open tabs', async () => {
    useTabStore.getState().openTab('session-title-2', '```json {"title":')
    listMock.mockResolvedValue({
      sessions: [{
        id: 'session-title-2',
        title: '使用bash写一个shell，随便写点什么东西',
        createdAt: '2026-05-07T00:00:00.000Z',
        modifiedAt: '2026-05-07T00:00:01.000Z',
        messageCount: 3,
        projectPath: '',
        workDir: '/workspace/project',
        workDirExists: true,
      }],
      total: 1,
    })

    await useSessionStore.getState().fetchSessions()

    expect(useTabStore.getState().tabs[0]?.title).toBe('使用bash写一个shell，随便写点什么东西')
  })

  it('syncs transcript runtime metadata before a session is opened from the sidebar', async () => {
    // Simulate a selection loaded from storage, not a choice made this run.
    useSessionRuntimeStore.setState({ selections: { 'session-runtime-1': {
      providerId: null,
      modelId: 'gpt-5.4',
      effortLevel: 'max',
    } } })
    listMock.mockResolvedValue({
      sessions: [{
        ...makeSession('session-runtime-1', '2026-07-13T05:57:05.818Z'),
        runtimeProviderId: 'provider-latest',
        runtimeModelId: 'anthropic/claude-opus-4.7',
        effortLevel: 'max',
      }],
      total: 1,
    })

    await useSessionStore.getState().fetchSessions()

    expect(useSessionRuntimeStore.getState().selections['session-runtime-1']).toEqual({
      providerId: 'provider-latest',
      modelId: 'anthropic/claude-opus-4.7',
      effortLevel: 'max',
    })
  })

  it('does not roll back a model selected while a session-list request is in flight', async () => {
    const response = {
      sessions: [{
        ...makeSession('model-switch', '2026-09-20T00:00:00Z'),
        runtimeProviderId: 'kimi', runtimeModelId: 'k3[1m]',
      }],
      total: 1,
    }
    const request = createDeferred<typeof response>()
    listMock.mockReturnValueOnce(request.promise)
    const refresh = useSessionStore.getState().fetchSessions()
    const selection = { providerId: 'deepseek', modelId: 'deepseek-v4-flash' }
    useSessionRuntimeStore.getState().setSelection('model-switch', selection)
    request.resolve(response)
    await refresh

    expect(useSessionRuntimeStore.getState().selections['model-switch']).toEqual(selection)
    expect(useSessionStore.getState().sessions[0]?.id).toBe('model-switch')
  })

  it('updates a session message count without changing other metadata', () => {
    useSessionStore.setState({
      sessions: [makeSession('session-count-1', '2026-05-07T00:00:00.000Z', 'Working session')],
    })

    useSessionStore.getState().updateSessionMessageCount('session-count-1', 0)

    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      id: 'session-count-1',
      title: 'Working session',
      messageCount: 0,
      workDir: '/workspace/project',
    })
  })

  it('hydrates only the selected historical session before activating its tab', () => {
    const historical = {
      ...makeSession('history-opened', '2025-01-01T00:00:00.000Z', 'Old worktree'),
      workDir: '/workspace/project/.claude/worktrees/old',
      workDirExists: false,
      workspaceState: 'worktree_removed' as const,
      permissionMode: 'acceptEdits',
      runtimeProviderId: 'provider-current',
      runtimeModelId: 'model-current',
      effortLevel: 'high' as const,
    }
    useSessionRuntimeStore.setState({ selections: { [historical.id]: {
      providerId: 'provider-stale',
      modelId: 'model-stale',
    } } })
    let observedAtActivation: unknown
    const unsubscribe = useTabStore.subscribe((state) => {
      if (state.activeTabId !== historical.id) return
      observedAtActivation = {
        session: useSessionStore.getState().sessions.find((session) => session.id === historical.id),
        runtime: useSessionRuntimeStore.getState().selections[historical.id],
      }
    })

    try {
      useSessionStore.getState().openHistoricalSession(historical)
    } finally {
      unsubscribe()
    }

    expect(observedAtActivation).toEqual({
      session: historical,
      runtime: {
        providerId: 'provider-current',
        modelId: 'model-current',
        effortLevel: 'high',
      },
    })
    expect(useTabStore.getState().tabs).toEqual([
      expect.objectContaining({ sessionId: historical.id, title: historical.title, type: 'session' }),
    ])
    expect(useSessionStore.getState().historicalSessionIds).toEqual(new Set([historical.id]))
    expect(listMock).not.toHaveBeenCalled()
  })

  it.each(['2025-01-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z'])(
    'keeps current metadata when the history snapshot is not newer (%s)',
    (snapshotTime) => {
      const current = {
        ...makeSession('history-current', '2026-08-01T00:00:00.000Z', 'Current title'),
        permissionMode: 'plan',
        runtimeProviderId: 'provider-current',
        runtimeModelId: 'model-current',
      }
      const snapshot = {
        ...current,
        title: 'Stale history title',
        modifiedAt: snapshotTime,
        workDir: '/workspace/stale-worktree',
        permissionMode: 'acceptEdits',
        runtimeProviderId: 'provider-stale',
        runtimeModelId: 'model-stale',
      }
      useSessionStore.setState({ sessions: [current] })

      useSessionStore.getState().openHistoricalSession(snapshot)

      expect(useSessionStore.getState().sessions).toEqual([current])
      expect(useSessionRuntimeStore.getState().selections[current.id]).toEqual({
        providerId: 'provider-current',
        modelId: 'model-current',
      })
      expect(useTabStore.getState().tabs[0]?.title).toBe(current.title)
    },
  )

  it.each(['ready', 'building'] as const)('retains opened history across bounded %s refreshes and releases closed tabs', async (indexState) => {
    const historical = makeSession('history-retained', '2025-01-01T00:00:00.000Z')
    const recent = makeSession('history-recent', '2026-08-01T00:00:00.000Z')
    listMock.mockResolvedValue({
      sessions: [recent],
      total: 2000,
      index: makeIndexStatus(indexState, 1000, 2000),
    })
    useSessionStore.getState().openHistoricalSession(historical)
    useSessionStore.getState().updateSessionPermissionMode(historical.id, 'plan')

    await useSessionStore.getState().fetchSessions()
    expect(useSessionStore.getState().sessions).toEqual([
      recent,
      { ...historical, permissionMode: 'plan' },
    ])
    expect(listMock).toHaveBeenLastCalledWith({ view: 'sidebar', perProjectLimit: 6 })

    useTabStore.getState().closeTab(historical.id)
    await useSessionStore.getState().fetchSessions()
    expect(useSessionStore.getState().sessions).toEqual([recent])
    expect(useSessionStore.getState().historicalSessionIds).toEqual(new Set())
    expect(listMock).toHaveBeenLastCalledWith({ view: 'sidebar', perProjectLimit: 6 })
  })

  it('uses fresh recent metadata when an opened historical session reenters the recent page', async () => {
    const historical = makeSession('history-updated', '2025-01-01T00:00:00.000Z')
    useSessionStore.getState().openHistoricalSession(historical)
    const refreshed = { ...historical, title: 'Updated elsewhere', permissionMode: 'plan' }
    listMock.mockResolvedValue({ sessions: [refreshed], total: 1 })

    await useSessionStore.getState().fetchSessions()
    useTabStore.getState().closeTab(historical.id)
    await useSessionStore.getState().fetchSessions()

    expect(useSessionStore.getState().sessions).toEqual([refreshed])
    expect(useSessionStore.getState().historicalSessionIds).toEqual(new Set())
  })

  it.each(['single', 'batch'] as const)('does not resurrect deleted history from a pending refresh after %s deletion', async (deletion) => {
    const historical = makeSession(`history-deleted-${deletion}`, '2025-01-01T00:00:00.000Z')
    const pending = createDeferred<{ sessions: ReturnType<typeof makeSession>[]; total: number }>()
    listMock.mockReturnValueOnce(pending.promise).mockResolvedValue({ sessions: [], total: 0 })
    deleteMock.mockResolvedValue({ ok: true })
    batchDeleteMock.mockResolvedValue({ ok: true, successes: [historical.id], failures: [] })
    useSessionStore.getState().openHistoricalSession(historical)
    const refresh = useSessionStore.getState().fetchSessions()

    if (deletion === 'single') await useSessionStore.getState().deleteSession(historical.id)
    else await useSessionStore.getState().deleteSessions([historical.id])
    pending.resolve({ sessions: [historical], total: 1 })
    await refresh

    expect(useSessionStore.getState().sessions).toEqual([])
    expect(useSessionStore.getState().historicalSessionIds).toEqual(new Set())
    expect(useSessionStore.getState().isLoading).toBe(false)
    await useSessionStore.getState().fetchSessions()
    expect(useSessionStore.getState().sessions).toEqual([])
  })

  it('requests a bounded preview for every project instead of a large global page', async () => {
    listMock.mockResolvedValue({
      sessions: [makeSession('session-newest', '2026-05-07T00:00:03.000Z')],
      total: 474,
      projects: [{ projectRoot: '/workspace/project', total: 474 }],
    })

    await useSessionStore.getState().fetchSessions()

    expect(listMock).toHaveBeenCalledWith({ view: 'sidebar', perProjectLimit: 6 })
    expect(useSessionStore.getState().projectSessionTotals).toEqual({
      '/workspace/project': 474,
    })
  })

  it('initializes a complete first project page and retries an empty history after failure', async () => {
    const root = '/workspace/first'
    const store = useSessionStore.getState()
    projectHistoryMock.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({ sessions: [], nextCursor: null })
    const first = store.loadMoreProjectSessions(root)
    const loading = useSessionStore.getState().projectHistory[root]
    expect(loading).toEqual({
      initialized: false, hasMore: true, nextCursor: null, sessionIds: new Set(),
      isLoading: true, error: null, requestId: expect.any(Number),
    })
    await first
    expect(useSessionStore.getState().projectHistory[root]).toEqual({ ...loading, isLoading: false, error: 'Offline' })
    await store.loadMoreProjectSessions(root)
    await store.loadMoreProjectSessions(root)
    expect(projectHistoryMock).toHaveBeenCalledTimes(2)
    expect(useSessionStore.getState().projectHistory[root]).toMatchObject({
      initialized: true, hasMore: false, nextCursor: null, isLoading: false, error: null, sessionIds: new Set(),
    })
  })

  it.each(['first page', 'expired cursor'])('stops before requesting the %s when a subscriber switches projects', async phase => {
    const root = '/workspace/project'
    const other = '/workspace/other'
    const store = useSessionStore.getState()
    if (phase === 'expired cursor') {
      projectHistoryMock.mockResolvedValueOnce({ sessions: [], nextCursor: 'expired' })
      await store.loadMoreProjectSessions(root)
      projectHistoryMock.mockRejectedValueOnce(new ApiError(409, 'Expired'))
    }
    projectHistoryMock.mockResolvedValue({ sessions: [], nextCursor: null })
    let replacement: Promise<void> | undefined
    const unsubscribe = useSessionStore.subscribe(state => {
      const page = state.projectHistory[root]
      if (page?.isLoading && !page.initialized) {
        store.releaseProjectHistory(root)
        replacement = store.loadMoreProjectSessions(other)
      }
    })
    try {
      await store.loadMoreProjectSessions(root)
      await replacement
      expect(projectHistoryMock.mock.calls.map(([params]) => params.projectRoot))
        .toEqual(phase === 'expired cursor' ? [root, root, other] : [other])
      expect(useSessionStore.getState().projectHistory[root]).toBeUndefined()
      expect(useSessionStore.getState().projectHistory[other]?.initialized).toBe(true)
    } finally {
      unsubscribe()
    }
  })

  it('does not sync an old project title into a replacement connection during page publication', async () => {
    const old = makeSession('same-project-id', '2025-01-01T00:00:00.000Z', 'Old project')
    projectHistoryMock.mockResolvedValueOnce({ sessions: [old], nextCursor: null })
    const unsubscribe = useSessionStore.subscribe(state => {
      if (!state.projectHistory[old.projectRoot]?.initialized) return
      endConnection()
      useTabStore.getState().openTab(old.id, 'Current project')
    })
    try {
      await useSessionStore.getState().loadMoreProjectSessions(old.projectRoot)
      expect(useSessionStore.getState().projectHistory[old.projectRoot]).toBeUndefined()
      expect(useTabStore.getState().tabs[0]?.title).toBe('Current project')
    } finally {
      unsubscribe()
    }
  })

  it('ignores an old project failure after reopening the same project', async () => {
    const row = makeSession('reopened', '2025-01-01T00:00:00.000Z')
    const root = row.projectRoot
    const old = createDeferred<void>()
    projectHistoryMock.mockReturnValueOnce(old.promise.then(() => { throw new Error('Old failure') }))
      .mockResolvedValueOnce({ sessions: [row], nextCursor: 'current' })
    const store = useSessionStore.getState()
    const previous = store.loadMoreProjectSessions(root)
    store.releaseProjectHistory(root)
    await store.loadMoreProjectSessions(root)
    const current = useSessionStore.getState().projectHistory[root]
    old.resolve()
    await previous
    expect(useSessionStore.getState().projectHistory[root]).toBe(current)
    expect(current).toMatchObject({ nextCursor: 'current', sessionIds: new Set([row.id]), error: null })
  })

  it('loads one project below its recent boundary without skipping restored old tabs and retains pages on refresh', async () => {
    const root = '/workspace/project'
    const recent = makeSession('project-recent', '2026-08-01T00:00:00.000Z')
    const old = makeSession('project-old', '2025-01-01T00:00:00.000Z')
    const restored = makeSession('project-restored', '2020-01-01T00:00:00.000Z')
    listMock.mockResolvedValue({ sessions: [recent], total: 5000 })
    await useSessionStore.getState().fetchSessions()
    useSessionStore.getState().openHistoricalSession(restored)
    projectHistoryMock.mockResolvedValue({ sessions: [old], nextCursor: 'next-project-page' })

    await useSessionStore.getState().loadMoreProjectSessions(root)
    await useSessionStore.getState().fetchSessions()

    expect(projectHistoryMock).toHaveBeenCalledExactlyOnceWith({
      projectRoot: root,
      limit: 50,
      beforeModifiedAt: recent.modifiedAt,
      beforeId: recent.id,
    }, expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(useSessionStore.getState().sessions.map((session) => session.id))
      .toEqual([recent.id, old.id, restored.id])
    expect(useSessionStore.getState().projectHistory[root]).toMatchObject({
      initialized: true,
      hasMore: true,
      nextCursor: 'next-project-page',
      isLoading: false,
      error: null,
    })
    expect(listMock).toHaveBeenLastCalledWith({ view: 'sidebar', perProjectLimit: 6 })
  })

  it('uses cursor pages once, deduplicates overlapping rows, and keeps current titles and runtime metadata', async () => {
    const root = '/workspace/project'
    const first = {
      ...makeSession('project-first', '2025-01-01T00:00:00.000Z'),
      runtimeProviderId: 'current-provider',
      runtimeModelId: 'current-model',
    }
    const second = makeSession('project-second', '2024-01-01T00:00:00.000Z')
    const pending = createDeferred<{ sessions: typeof first[]; nextCursor: string | null }>()
    projectHistoryMock.mockReturnValueOnce(pending.promise)
    const initial = useSessionStore.getState().loadMoreProjectSessions(root)
    await useSessionStore.getState().loadMoreProjectSessions(root)
    expect(projectHistoryMock).toHaveBeenCalledOnce()
    pending.resolve({ sessions: [first], nextCursor: 'cursor-1' })
    await initial
    useSessionStore.getState().updateSessionTitle(first.id, 'Fresh rename')
    projectHistoryMock.mockResolvedValueOnce({
      sessions: [{ ...first, runtimeModelId: 'stale-model' }, second],
      nextCursor: null,
    })

    await useSessionStore.getState().loadMoreProjectSessions(root)
    await useSessionStore.getState().loadMoreProjectSessions(root)

    expect(projectHistoryMock).toHaveBeenCalledTimes(2)
    expect(projectHistoryMock).toHaveBeenLastCalledWith({ projectRoot: root, limit: 50, cursor: 'cursor-1' }, expect.anything())
    expect(useSessionStore.getState().sessions).toEqual([{ ...first, title: 'Fresh rename' }, second])
    expect(useSessionRuntimeStore.getState().selections).toEqual({})
    useSessionStore.getState().openHistoricalSession(first)
    expect(useSessionRuntimeStore.getState().selections[first.id]?.modelId).toBe('current-model')
    expect(useSessionStore.getState().projectHistory[root]).toMatchObject({ hasMore: false, nextCursor: null })
  })

  it('anchors project history to the original recent page even when a row later changes activity time', async () => {
    const root = '/workspace/project'
    const recent = makeSession('snapshot-boundary', '2026-08-01T00:00:00.000Z')
    listMock.mockResolvedValue({ sessions: [recent], total: 5000 })
    await useSessionStore.getState().fetchSessions()
    useSessionStore.getState().hydrateHistoricalSessions([{ ...recent, modifiedAt: '2026-09-01T00:00:00.000Z' }])
    projectHistoryMock.mockResolvedValue({ sessions: [], nextCursor: null })

    await useSessionStore.getState().loadMoreProjectSessions(root)

    expect(projectHistoryMock).toHaveBeenCalledWith({
      projectRoot: root, limit: 50, beforeModifiedAt: recent.modifiedAt, beforeId: recent.id,
    }, expect.anything())
  })

  it('does not use an incomplete index-building page as a project history boundary', async () => {
    const root = '/workspace/project'
    listMock.mockResolvedValue({
      sessions: [makeSession('partial-old-row', '2020-01-01T00:00:00.000Z')],
      total: 1,
      index: makeIndexStatus('building', 1, 5000),
    })
    await useSessionStore.getState().fetchSessions()
    projectHistoryMock.mockResolvedValue({ sessions: [], nextCursor: null })

    await useSessionStore.getState().loadMoreProjectSessions(root)

    expect(projectHistoryMock).toHaveBeenCalledWith({ projectRoot: root, limit: 50 }, expect.anything())
  })

  it('releases a collapsed project page but keeps recent and open-tab metadata', async () => {
    const root = '/workspace/project'
    const recent = makeSession('collapse-recent', '2026-08-01T00:00:00.000Z')
    const opened = makeSession('collapse-opened', '2025-01-01T00:00:00.000Z')
    const extra = makeSession('collapse-extra', '2024-01-01T00:00:00.000Z')
    listMock.mockResolvedValue({ sessions: [recent], total: 5000 })
    await useSessionStore.getState().fetchSessions()
    projectHistoryMock.mockResolvedValue({ sessions: [recent, opened, extra], nextCursor: null })
    await useSessionStore.getState().loadMoreProjectSessions(root)
    useTabStore.getState().openTab(opened.id, opened.title)

    useSessionStore.getState().releaseProjectHistory(root)

    expect(useSessionStore.getState().projectHistory[root]).toBeUndefined()
    expect(useSessionStore.getState().sessions).toEqual([recent, opened])
    await useSessionStore.getState().fetchSessions()
    expect(useSessionStore.getState().sessions).toEqual([recent, opened])
    useTabStore.getState().closeTab(opened.id)
    await useSessionStore.getState().fetchSessions()
    expect(useSessionStore.getState().sessions).toEqual([recent])
  })

  it('ignores canceled project responses after collapse and keeps other project requests independent', async () => {
    const firstRoot = '/workspace/project'
    const secondRoot = '/workspace/another'
    const pending = createDeferred<{ sessions: ReturnType<typeof makeSession>[]; nextCursor: null }>()
    const stale = makeSession('collapsed-response', '2024-01-01T00:00:00.000Z')
    const other = { ...makeSession('other-project', '2025-01-01T00:00:00.000Z'), projectRoot: secondRoot }
    projectHistoryMock.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ sessions: [other], nextCursor: null })
    const loading = useSessionStore.getState().loadMoreProjectSessions(firstRoot)
    const signal = projectHistoryMock.mock.calls[0]![1].signal as AbortSignal
    await useSessionStore.getState().loadMoreProjectSessions(secondRoot)

    useSessionStore.getState().releaseProjectHistory(firstRoot)
    expect(signal.aborted).toBe(true)
    pending.resolve({ sessions: [stale], nextCursor: null })
    await loading

    expect(useSessionStore.getState().sessions).toEqual([other])
    expect(useSessionStore.getState().projectHistory[firstRoot]).toBeUndefined()
    expect(useSessionStore.getState().projectHistory[secondRoot]?.initialized).toBe(true)
  })

  it.each(['page', 'expired cursor'])('ignores a late project %s on a replacement connection', async outcome => {
    const root = '/workspace/project'
    const item = makeSession('same-id', '2025-01-01T00:00:00.000Z', 'Current')
    const stale = { ...item, title: 'Old', modifiedAt: '2026-01-01T00:00:00.000Z' }
    const store = useSessionStore.getState()
    projectHistoryMock.mockResolvedValueOnce({ sessions: [], nextCursor: 'old-cursor' })
    await store.loadMoreProjectSessions(root)
    if (outcome === 'page') projectHistoryMock.mockResolvedValueOnce({ sessions: [stale], nextCursor: null })
    else projectHistoryMock.mockRejectedValueOnce(new ApiError(409, 'Expired'))
    const old = store.loadMoreProjectSessions(root)
    const signal = projectHistoryMock.mock.calls[1]![1].signal as AbortSignal
    endConnection()
    useSessionStore.setState({ sessions: [item] })
    useTabStore.getState().openTab(item.id, item.title)
    await old
    expect(projectHistoryMock).toHaveBeenCalledTimes(2)
    expect(useSessionStore.getState().sessions).toEqual([item])
    expect(useTabStore.getState().tabs[0]?.title).toBe(item.title)
    expect(useSessionStore.getState().projectHistory[root]).toBeUndefined()
    expect(signal.aborted).toBe(true)
  })

  it('starts project history immediately on a replacement connection without the previous recent boundary', async () => {
    const root = '/workspace/project'
    const recent = makeSession('old-recent', '2025-01-01T00:00:00.000Z')
    const fresh = makeSession('fresh', '2025-02-01T00:00:00.000Z')
    const store = useSessionStore.getState()
    listMock.mockResolvedValueOnce({ sessions: [recent] })
    await store.fetchSessions()
    const pending = createDeferred<{ sessions: typeof recent[]; nextCursor: null }>()
    projectHistoryMock.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ sessions: [fresh], nextCursor: null })
    const first = store.loadMoreProjectSessions(root)
    endConnection()
    const next = store.loadMoreProjectSessions(root)
    pending.resolve({ sessions: [recent], nextCursor: null })
    await Promise.all([first, next])
    expect(projectHistoryMock).toHaveBeenCalledTimes(2)
    expect(projectHistoryMock).toHaveBeenLastCalledWith({ projectRoot: root, limit: 50 }, expect.anything())
    expect(useSessionStore.getState().projectHistory[root]?.sessionIds).toEqual(new Set([fresh.id]))
  })

  it('keeps previous project metadata out of a restored tab with the same ID', async () => {
    const old = makeSession('same-project', '2026-01-01T00:00:00.000Z')
    const fresh = makeSession(old.id, '2025-01-01T00:00:00.000Z', 'Current')
    const store = useSessionStore.getState()
    listMock.mockResolvedValueOnce({ sessions: [old] })
    await store.fetchSessions()
    store.updateSessionTitle(old.id, 'Old title')
    store.updateSessionWorkDir(old.id, '/old')
    endConnection()
    store.openHistoricalSession(fresh)
    expect(useSessionStore.getState().sessions).toEqual([fresh])
    expect(useTabStore.getState().tabs[0]?.title).toBe(fresh.title)
  })

  it('drops a project selection before a replacement connection reuses the same ID', async () => {
    const item = makeSession('selected', '2026-01-01T00:00:00.000Z')
    const store = useSessionStore.getState()
    store.openHistoricalSession(item)
    store.enterBatchMode()
    store.selectSessions([item.id])
    endConnection()
    listMock.mockResolvedValueOnce({ sessions: [{ ...item, title: 'Other host' }] })
    await store.fetchSessions()
    expect(useSessionStore.getState()).toMatchObject({
      activeSessionId: null, selectedSessionIds: new Set(), isBatchMode: false,
    })
  })

  it('releases an interrupted sidebar refresh on a replacement connection', async () => {
    listMock.mockResolvedValueOnce({ sessions: [makeSession('old', '2026-01-01T00:00:00.000Z')] })
    const loading = useSessionStore.getState().fetchSessions()
    endConnection()
    await loading
    expect(useSessionStore.getState()).toMatchObject({ isLoading: false, sessions: [] })
  })

  it('retains the expanded project and cursor when Electron rediscovers its sidecar', async () => {
    vi.stubGlobal('desktopHost', { isDesktop: true })
    try {
      const item = makeSession('old-page', '2025-01-01T00:00:00.000Z')
      projectHistoryMock.mockResolvedValueOnce({ sessions: [item], nextCursor: 'older' })
        .mockResolvedValue({ sessions: [], nextCursor: null })
      const store = useSessionStore.getState()
      await store.loadMoreProjectSessions(item.projectRoot)
      const loading = store.loadMoreProjectSessions(item.projectRoot)
      endConnection()
      await loading
      expect(useSessionStore.getState().sessions).toEqual([item])
      expect(useSessionStore.getState().projectHistory[item.projectRoot]).toMatchObject({ nextCursor: 'older', isLoading: false })
      await store.loadMoreProjectSessions(item.projectRoot)
      expect(projectHistoryMock).toHaveBeenCalledTimes(3)
      expect(projectHistoryMock).toHaveBeenLastCalledWith({ projectRoot: item.projectRoot, limit: 50, cursor: 'older' }, expect.anything())
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps a reopened project request current when the canceled request finishes late', async () => {
    const root = '/workspace/project'
    const oldPage = createDeferred<{ sessions: ReturnType<typeof makeSession>[]; nextCursor: null }>()
    const newPage = createDeferred<{ sessions: ReturnType<typeof makeSession>[]; nextCursor: null }>()
    const stale = makeSession('project-canceled', '2024-01-01T00:00:00.000Z')
    const fresh = makeSession('project-reopened', '2025-01-01T00:00:00.000Z')
    projectHistoryMock.mockReturnValueOnce(oldPage.promise).mockReturnValueOnce(newPage.promise)
    const oldLoading = useSessionStore.getState().loadMoreProjectSessions(root)
    useSessionStore.getState().releaseProjectHistory(root)
    const newLoading = useSessionStore.getState().loadMoreProjectSessions(root)

    oldPage.resolve({ sessions: [stale], nextCursor: null })
    await oldLoading
    expect(useSessionStore.getState().projectHistory[root]?.isLoading).toBe(true)
    expect(useSessionStore.getState().sessions).toEqual([])
    newPage.resolve({ sessions: [fresh], nextCursor: null })
    await newLoading

    expect(useSessionStore.getState().sessions).toEqual([fresh])
    expect(useSessionStore.getState().projectHistory[root]).toMatchObject({ isLoading: false, hasMore: false })
  })

  it.each(['single', 'batch'] as const)('does not resurrect %s-deleted rows from an in-flight project page', async (deletion) => {
    const root = '/workspace/project'
    const deleted = makeSession(`project-delete-${deletion}`, '2025-01-01T00:00:00.000Z')
    const retained = makeSession('project-retained', '2024-01-01T00:00:00.000Z')
    const pending = createDeferred<{ sessions: ReturnType<typeof makeSession>[]; nextCursor: string | null }>()
    projectHistoryMock
      .mockResolvedValueOnce({ sessions: [deleted], nextCursor: 'cursor-1' })
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ sessions: [deleted], nextCursor: null })
    await useSessionStore.getState().loadMoreProjectSessions(root)
    const loading = useSessionStore.getState().loadMoreProjectSessions(root)
    deleteMock.mockResolvedValue({ ok: true })
    batchDeleteMock.mockResolvedValue({ ok: true, successes: [deleted.id], failures: [] })

    if (deletion === 'single') await useSessionStore.getState().deleteSession(deleted.id)
    else await useSessionStore.getState().deleteSessions([deleted.id])
    pending.resolve({ sessions: [deleted, retained], nextCursor: 'cursor-after-delete' })
    await loading
    await useSessionStore.getState().loadMoreProjectSessions(root)

    expect(useSessionStore.getState().sessions).toEqual([retained])
    expect(useSessionStore.getState().projectHistory[root]?.sessionIds).toEqual(new Set([retained.id]))
  })

  it('keeps the same project cursor on a retryable error', async () => {
    const root = '/workspace/project'
    projectHistoryMock
      .mockResolvedValueOnce({ sessions: [], nextCursor: 'retry-cursor' })
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValueOnce({ sessions: [], nextCursor: null })
    await useSessionStore.getState().loadMoreProjectSessions(root)
    await useSessionStore.getState().loadMoreProjectSessions(root)

    expect(useSessionStore.getState().projectHistory[root]).toMatchObject({ isLoading: false, error: 'Offline', nextCursor: 'retry-cursor', hasMore: true })
    await useSessionStore.getState().loadMoreProjectSessions(root)
    expect(projectHistoryMock).toHaveBeenLastCalledWith({ projectRoot: root, limit: 50, cursor: 'retry-cursor' }, expect.anything())
    expect(useSessionStore.getState().projectHistory[root]).toMatchObject({ error: null, hasMore: false })
  })

  it('restarts an expired project cursor once without discarding visible rows', async () => {
    const root = '/workspace/project'
    const existing = makeSession('project-expired', '2025-01-01T00:00:00.000Z')
    projectHistoryMock
      .mockResolvedValueOnce({ sessions: [existing], nextCursor: 'expired-cursor' })
      .mockRejectedValueOnce(new ApiError(409, { code: 'PROJECT_HISTORY_CURSOR_EXPIRED' }))
      .mockResolvedValueOnce({ sessions: [existing], nextCursor: 'fresh-cursor' })

    await useSessionStore.getState().loadMoreProjectSessions(root)
    await useSessionStore.getState().loadMoreProjectSessions(root)

    expect(projectHistoryMock).toHaveBeenLastCalledWith({ projectRoot: root, limit: 50 }, expect.anything())
    expect(useSessionStore.getState().sessions).toEqual([existing])
    expect(useSessionStore.getState().projectHistory[root]).toMatchObject({ nextCursor: 'fresh-cursor', error: null })
  })

  it('allows a fresh retry when resetting an expired project cursor also fails', async () => {
    const root = '/workspace/project'
    projectHistoryMock
      .mockResolvedValueOnce({ sessions: [], nextCursor: 'expired-cursor' })
      .mockRejectedValueOnce(new ApiError(409, { code: 'PROJECT_HISTORY_CURSOR_EXPIRED' }))
      .mockRejectedValueOnce(new Error('Unavailable'))
      .mockResolvedValueOnce({ sessions: [], nextCursor: null })
    await useSessionStore.getState().loadMoreProjectSessions(root)
    await useSessionStore.getState().loadMoreProjectSessions(root)

    expect(projectHistoryMock).toHaveBeenCalledTimes(3)
    expect(useSessionStore.getState().projectHistory[root]).toMatchObject({ error: 'Unavailable', nextCursor: null, initialized: false, isLoading: false })
    await useSessionStore.getState().loadMoreProjectSessions(root)
    expect(projectHistoryMock).toHaveBeenLastCalledWith({ projectRoot: root, limit: 50 }, expect.anything())
    expect(useSessionStore.getState().projectHistory[root]).toMatchObject({ error: null, initialized: true, hasMore: false })
  })

  it('ignores stale session list responses when a newer refresh finishes first', async () => {
    const slow = createDeferred<{
      sessions: Array<{
        id: string
        title: string
        createdAt: string
        modifiedAt: string
        messageCount: number
        projectPath: string
        workDir: string | null
        workDirExists: boolean
      }>
      total: number
    }>()
    const fast = createDeferred<{
      sessions: Array<{
        id: string
        title: string
        createdAt: string
        modifiedAt: string
        messageCount: number
        projectPath: string
        workDir: string | null
        workDirExists: boolean
      }>
      total: number
    }>()
    listMock
      .mockReturnValueOnce(slow.promise)
      .mockReturnValueOnce(fast.promise)

    const first = useSessionStore.getState().fetchSessions()
    const second = useSessionStore.getState().fetchSessions()

    fast.resolve({
      sessions: [{
        id: 'new-session',
        title: 'New session',
        createdAt: '2026-05-07T00:00:00.000Z',
        modifiedAt: '2026-05-07T00:00:02.000Z',
        messageCount: 1,
        projectPath: '',
        workDir: '/workspace/new',
        workDirExists: true,
      }],
      total: 1,
    })
    await second

    slow.resolve({
      sessions: [{
        id: 'old-session',
        title: 'Old session',
        createdAt: '2026-05-07T00:00:00.000Z',
        modifiedAt: '2026-05-07T00:00:01.000Z',
        messageCount: 1,
        projectPath: '',
        workDir: '/workspace/old',
        workDirExists: true,
      }],
      total: 1,
    })
    await first

    expect(useSessionStore.getState().sessions).toHaveLength(1)
    expect(useSessionStore.getState().sessions[0]?.id).toBe('new-session')
  })

  it('keeps older servers without index status backward compatible', async () => {
    useSessionStore.setState({
      indexStatus: makeIndexStatus('building', 3, 10),
    })
    listMock.mockResolvedValue({
      sessions: [makeSession('legacy-session', '2026-07-15T00:00:00.000Z')],
      total: 1,
    })

    await useSessionStore.getState().fetchSessions()

    expect(useSessionStore.getState().sessions.map((session) => session.id)).toEqual(['legacy-session'])
    expect(useSessionStore.getState().indexStatus).toBeNull()
  })

  it('merges partial building rows without clearing active or selected sessions', async () => {
    const retained = makeSession('retained-session', '2026-07-15T00:00:01.000Z')
    useSessionStore.setState({
      sessions: [retained],
      activeSessionId: retained.id,
      isBatchMode: true,
      selectedSessionIds: new Set([retained.id]),
    })
    listMock.mockResolvedValue({
      sessions: [makeSession('newly-indexed', '2026-07-15T00:00:02.000Z')],
      total: 2,
      index: makeIndexStatus('building', 1, 2),
    })

    await useSessionStore.getState().fetchSessions()

    const state = useSessionStore.getState()
    expect(state.sessions.map((session) => session.id)).toEqual(['newly-indexed', 'retained-session'])
    expect(state.activeSessionId).toBe(retained.id)
    expect([...state.selectedSessionIds]).toEqual([retained.id])
    expect(state.indexStatus).toMatchObject({ state: 'building', indexed: 1, discovered: 2 })
  })

  it('treats ready rows as an authoritative replacement', async () => {
    useSessionStore.setState({
      sessions: [makeSession('stale-session', '2026-07-15T00:00:01.000Z')],
    })
    listMock.mockResolvedValue({
      sessions: [makeSession('ready-session', '2026-07-15T00:00:02.000Z')],
      total: 1,
      index: makeIndexStatus('ready', 1, 1),
    })

    await useSessionStore.getState().fetchSessions()

    expect(useSessionStore.getState().sessions.map((session) => session.id)).toEqual(['ready-session'])
    expect(useSessionStore.getState().indexStatus?.state).toBe('ready')
  })

  it('treats off rows as an authoritative file-backed replacement', async () => {
    useSessionStore.setState({
      sessions: [makeSession('stale-session', '2026-07-15T00:00:01.000Z')],
    })
    listMock.mockResolvedValue({
      sessions: [makeSession('file-session', '2026-07-15T00:00:02.000Z')],
      total: 1,
      index: makeIndexStatus('off'),
    })

    await useSessionStore.getState().fetchSessions()

    expect(useSessionStore.getState().sessions.map((session) => session.id)).toEqual(['file-session'])
    expect(useSessionStore.getState().indexStatus?.state).toBe('off')
  })

  it('keeps loading without showing an error when the first building page is empty', async () => {
    listMock.mockResolvedValue({
      sessions: [],
      total: 10,
      index: makeIndexStatus('building', 0, 10),
    })

    await useSessionStore.getState().fetchSessions()

    expect(useSessionStore.getState()).toMatchObject({
      sessions: [],
      isLoading: true,
      error: null,
      indexStatus: { state: 'building', indexed: 0, discovered: 10 },
    })
  })

  it('rejects a slower old response for both rows and index progress', async () => {
    const slow = createDeferred<{
      sessions: ReturnType<typeof makeSession>[]
      total: number
      index: ReturnType<typeof makeIndexStatus>
    }>()
    const fast = createDeferred<{
      sessions: ReturnType<typeof makeSession>[]
      total: number
      index: ReturnType<typeof makeIndexStatus>
    }>()
    listMock.mockReturnValueOnce(slow.promise).mockReturnValueOnce(fast.promise)

    const first = useSessionStore.getState().fetchSessions()
    const second = useSessionStore.getState().fetchSessions()

    fast.resolve({
      sessions: [makeSession('new-session', '2026-07-15T00:00:02.000Z')],
      total: 1,
      index: makeIndexStatus('building', 8, 10),
    })
    await second
    slow.resolve({
      sessions: [makeSession('old-session', '2026-07-15T00:00:01.000Z')],
      total: 1,
      index: makeIndexStatus('building', 2, 10),
    })
    await first

    expect(useSessionStore.getState().sessions.map((session) => session.id)).toEqual(['new-session'])
    expect(useSessionStore.getState().indexStatus).toMatchObject({ indexed: 8, discovered: 10 })
  })

  it('treats degraded fallback rows as an authoritative file-backed replacement', async () => {
    useSessionStore.setState({
      sessions: [makeSession('known-session', '2026-07-15T00:00:01.000Z')],
    })
    listMock.mockResolvedValue({
      sessions: [makeSession('fallback-session', '2026-07-15T00:00:02.000Z')],
      total: 2,
      index: makeIndexStatus('degraded', 1, 2),
    })

    await useSessionStore.getState().fetchSessions()

    expect(useSessionStore.getState().sessions.map((session) => session.id)).toEqual(['fallback-session'])
    expect(useSessionStore.getState().error).toBeNull()
    expect(useSessionStore.getState().indexStatus?.state).toBe('degraded')
  })

  it('keeps shadow building responses authoritative and bounded by the requested limit', async () => {
    useSessionStore.setState({
      sessions: [makeSession('stale-session', '2026-07-15T00:00:01.000Z')],
    })
    const fileSessions = Array.from({ length: 400 }, (_, index) => (
      makeSession(`file-session-${index}`, `2026-07-15T00:${String(index % 60).padStart(2, '0')}:02.000Z`)
    ))
    listMock.mockResolvedValue({
      sessions: fileSessions,
      total: fileSessions.length,
      index: {
        ...makeIndexStatus('building', 200, 400),
        mode: 'shadow',
      },
    })

    await useSessionStore.getState().fetchSessions()

    const sessions = useSessionStore.getState().sessions
    expect(sessions).toHaveLength(400)
    expect(sessions.some((session) => session.id === 'stale-session')).toBe(false)
    expect(useSessionStore.getState().indexStatus).toMatchObject({ mode: 'shadow', state: 'building' })
  })

  it('sends lean at creation and retains the server profile after refresh', async () => {
    createMock.mockResolvedValue({ sessionId: 'lean-session' })
    listMock.mockImplementation(() => new Promise(() => {}))
    await useSessionStore.getState().createSession('/workspace/repo', { agentProfile: 'lean' })
    expect(createMock).toHaveBeenCalledWith({ workDir: '/workspace/repo', agentProfile: 'lean' })
    const created = useSessionStore.getState().sessions.find(s => s.id === 'lean-session')!
    expect(created.agentProfile).toBe('lean')
    listMock.mockResolvedValue({ sessions: [created], total: 1 })
    await useSessionStore.getState().fetchSessions()
    expect(useSessionStore.getState().sessions[0]?.agentProfile).toBe('lean')
  })

  it('forwards direct branch switch repository options when creating a session', async () => {
    createMock.mockResolvedValue({ sessionId: 'session-branch-switch', workDir: '/workspace/repo' })
    listMock.mockImplementation(() => new Promise(() => {}))

    await useSessionStore.getState().createSession('/workspace/repo', {
      repository: { branch: 'feature/rail', worktree: false },
    })

    expect(createMock).toHaveBeenCalledWith({
      workDir: '/workspace/repo',
      repository: { branch: 'feature/rail', worktree: false },
    })
  })

  it('forwards isolated worktree repository options when creating a session', async () => {
    createMock.mockResolvedValue({
      sessionId: 'session-worktree-launch',
      workDir: '/workspace/repo/.claude/worktrees/desktop-feature-rail-12345678',
    })
    listMock.mockImplementation(() => new Promise(() => {}))

    await useSessionStore.getState().createSession('/workspace/repo', {
      repository: { branch: 'feature/rail', worktree: true },
    })

    expect(createMock).toHaveBeenCalledWith({
      workDir: '/workspace/repo',
      repository: { branch: 'feature/rail', worktree: true },
    })
    expect(useSessionStore.getState().sessions[0]?.workDir)
      .toBe('/workspace/repo/.claude/worktrees/desktop-feature-rail-12345678')
  })

  it('uses the global default permission mode for new sessions when no session override is provided', async () => {
    useSettingsStore.setState({ permissionMode: 'bypassPermissions' })
    createMock.mockResolvedValue({ sessionId: 'session-default-permission', workDir: '/workspace/repo' })
    listMock.mockImplementation(() => new Promise(() => {}))

    await useSessionStore.getState().createSession('/workspace/repo')

    expect(createMock).toHaveBeenCalledWith({
      workDir: '/workspace/repo',
      permissionMode: 'bypassPermissions',
    })
    expect(useSessionStore.getState().sessions[0]?.permissionMode).toBe('bypassPermissions')
  })

  it('keeps an explicit session permission override ahead of the global default', async () => {
    useSettingsStore.setState({ permissionMode: 'bypassPermissions' })
    createMock.mockResolvedValue({ sessionId: 'session-explicit-permission', workDir: '/workspace/repo' })
    listMock.mockImplementation(() => new Promise(() => {}))

    await useSessionStore.getState().createSession('/workspace/repo', {
      permissionMode: 'acceptEdits',
    })

    expect(createMock).toHaveBeenCalledWith({
      workDir: '/workspace/repo',
      permissionMode: 'acceptEdits',
    })
    expect(useSessionStore.getState().sessions[0]?.permissionMode).toBe('acceptEdits')
  })

  it('invalidates cached recent projects after deleting a session', async () => {
    deleteMock.mockResolvedValue({ ok: true })
    useSessionStore.setState({
      sessions: [makeSession('session-delete-1', '2026-05-07T00:00:00.000Z')],
      activeSessionId: 'session-delete-1',
    })

    await useSessionStore.getState().deleteSession('session-delete-1')

    expect(deleteMock).toHaveBeenCalledWith('session-delete-1')
    expect(invalidateRecentProjectsCacheMock).toHaveBeenCalledOnce()
    expect(useSessionStore.getState().sessions).toEqual([])
    expect(useSessionStore.getState().activeSessionId).toBeNull()
  })

  it('cleans up review comments only for confirmed deletions, including partial success', async () => {
    const store = useWorkspaceChatContextStore.getState()
    const notes = () => useWorkspaceChatContextStore.getState().reviewNotesBySession
    for (const id of ['removed', 'retained']) {
      store.addReference(id, {
        kind: 'code-comment', source: { kind: 'commit', commit: 'abc' },
        quote: 'x', note: 'Check', path: 'a.ts', name: 'a.ts', snapshot: 'v1',
        lineStart: 1, lineEnd: 1, hunkId: 'hunk', diffSide: 'new',
      })
    }
    batchDeleteMock.mockResolvedValue({ successes: ['removed'], failures: [{ sessionId: 'retained', message: 'locked' }] })
    await useSessionStore.getState().deleteSessions(['removed', 'retained'])
    expect(notes().removed).toBeUndefined()
    expect(notes().retained).toHaveLength(1)
    deleteMock.mockResolvedValue({ ok: true })
    await useSessionStore.getState().deleteSession('retained')
    expect(notes().retained).toBeUndefined()
  })

  it('invalidates cached recent projects after successful batch deletion', async () => {
    batchDeleteMock.mockResolvedValue({
      ok: true,
      successes: ['session-delete-a'],
      failures: [{ sessionId: 'session-delete-b', message: 'locked' }],
    })
    useSessionStore.setState({
      sessions: [
        makeSession('session-delete-a', '2026-05-07T00:00:00.000Z'),
        makeSession('session-delete-b', '2026-05-07T00:00:01.000Z'),
      ],
      activeSessionId: 'session-delete-b',
    })

    const result = await useSessionStore.getState().deleteSessions([
      'session-delete-a',
      'session-delete-b',
      'session-delete-a',
    ])

    expect(batchDeleteMock).toHaveBeenCalledWith(['session-delete-a', 'session-delete-b'])
    expect(result.successes).toEqual(['session-delete-a'])
    expect(invalidateRecentProjectsCacheMock).toHaveBeenCalledOnce()
    expect(useSessionStore.getState().sessions.map((session) => session.id)).toEqual(['session-delete-b'])
    expect(useSessionStore.getState().activeSessionId).toBe('session-delete-b')
  })

  it('keeps cached recent projects when batch deletion has no successes', async () => {
    batchDeleteMock.mockResolvedValue({
      ok: false,
      successes: [],
      failures: [{ sessionId: 'session-delete-b', message: 'locked' }],
    })
    useSessionStore.setState({
      sessions: [makeSession('session-delete-b', '2026-05-07T00:00:01.000Z')],
      activeSessionId: 'session-delete-b',
    })

    await useSessionStore.getState().deleteSessions(['session-delete-b'])

    expect(invalidateRecentProjectsCacheMock).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions.map((session) => session.id)).toEqual(['session-delete-b'])
  })

  it('returns the branched session before the background refresh completes', async () => {
    branchMock.mockResolvedValue({
      sessionId: 'session-branch-1',
      title: 'Branch from here',
      workDir: '/workspace/repo/branches/session-branch-1',
      sourceSessionId: 'session-source-1',
      targetMessageId: 'transcript-message-1',
    })
    listMock.mockImplementation(() => new Promise(() => {}))
    useSessionStore.setState({
      sessions: [{
        id: 'session-source-1',
        title: 'Source session',
        createdAt: '2026-05-19T00:00:00.000Z',
        modifiedAt: '2026-05-19T00:00:00.000Z',
        messageCount: 4,
        projectPath: '/workspace/repo',
        projectRoot: '/workspace/repo',
        workDir: '/workspace/repo',
        workDirExists: true,
      }],
    })

    const result = await Promise.race([
      useSessionStore.getState().branchSession('session-source-1', 'transcript-message-1'),
      delay(100).then(() => 'timed-out'),
    ])

    expect(result).toMatchObject({
      sessionId: 'session-branch-1',
      title: 'Branch from here',
      workDir: '/workspace/repo/branches/session-branch-1',
    })
    expect(branchMock).toHaveBeenCalledWith('session-source-1', {
      targetMessageId: 'transcript-message-1',
    })
    expect(invalidateRecentProjectsCacheMock).toHaveBeenCalledOnce()
    expect(useSessionStore.getState().activeSessionId).toBe('session-branch-1')
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      id: 'session-branch-1',
      title: 'Branch from here',
      projectPath: '/workspace/repo',
      workDir: '/workspace/repo/branches/session-branch-1',
      projectRoot: '/workspace/repo',
      workDirExists: true,
    })
    expect(listMock).toHaveBeenCalledOnce()
  })

  it('updates an existing optimistic branch row when the branch session id is already present', async () => {
    branchMock.mockResolvedValue({
      sessionId: 'session-branch-existing',
      title: 'Updated branch',
      workDir: '/workspace/repo/branches/session-branch-existing',
      sourceSessionId: 'session-source-1',
      targetMessageId: 'transcript-message-2',
    })
    listMock.mockImplementation(() => new Promise(() => {}))
    useSessionStore.setState({
      sessions: [
        {
          id: 'session-branch-existing',
          title: 'Old branch title',
          createdAt: '2026-05-18T00:00:00.000Z',
          modifiedAt: '2026-05-18T00:00:00.000Z',
          messageCount: 3,
          projectPath: '/workspace/old',
          projectRoot: '/workspace/old',
          workDir: '/workspace/old',
          workDirExists: true,
        },
        {
          id: 'session-source-1',
          title: 'Source session',
          createdAt: '2026-05-19T00:00:00.000Z',
          modifiedAt: '2026-05-19T00:00:00.000Z',
          messageCount: 4,
          projectPath: '/workspace/repo',
          projectRoot: '/workspace/repo',
          workDir: '/workspace/repo',
          workDirExists: true,
        },
      ],
    })

    await useSessionStore.getState().branchSession('session-source-1', 'transcript-message-2')

    expect(useSessionStore.getState().sessions).toHaveLength(2)
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      id: 'session-branch-existing',
      title: 'Updated branch',
      projectPath: '/workspace/repo',
      projectRoot: '/workspace/repo',
      workDir: '/workspace/repo/branches/session-branch-existing',
    })
  })
})
