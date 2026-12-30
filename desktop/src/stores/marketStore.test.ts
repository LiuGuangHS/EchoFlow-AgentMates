import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('../api/market', () => ({
  marketApi: {
    list: vi.fn(),
    detail: vi.fn(),
    fileContent: vi.fn(),
    install: vi.fn(),
    uninstall: vi.fn(),
    status: vi.fn(),
  },
}))

import { marketApi } from '../api/market'
import { endConnection } from '../api/connectionLifetime'
import { useMarketStore, classifyInstallError, marketOwnerOf, marketSkillKey } from './marketStore'
import { ApiError } from '../api/client'
import type { MarketListResponse, NormalizedSkill, NormalizedSkillDetail } from '../types/market'

const mockedApi = vi.mocked(marketApi)

function makeSkill(overrides: Partial<NormalizedSkill> = {}): NormalizedSkill {
  return {
    id: 'clawhub:demo',
    source: 'clawhub',
    slug: 'demo',
    name: 'Demo',
    summary: 'A demo skill',
    author: { handle: 'alice' },
    stats: { downloads: 10 },
    tags: [],
    securityStatus: 'unknown',
    installState: 'installable',
    ...overrides,
  }
}

function makeDetail(overrides: Partial<NormalizedSkillDetail> = {}): NormalizedSkillDetail {
  return {
    ...makeSkill(),
    description: '# Demo',
    files: [{ path: 'SKILL.md', size: 10, language: 'markdown', tooBig: false }],
    totalSize: 10,
    ...overrides,
  }
}

function listResponse(items: NormalizedSkill[], nextCursor: string | null = null): MarketListResponse {
  return {
    items,
    nextCursor,
    sources: {
      clawhub: { status: 'ok' },
      skillhub: { status: 'ok' },
    },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  vi.clearAllMocks()
  useMarketStore.setState({
    items: [],
    nextCursor: null,
    sources: {},
    scope: 'catalog',
    category: 'all',
    total: null,
    categories: [],
    catalogGeneratedAt: null,
    query: '',
    liveQuery: '',
    filters: { source: 'all', security: 'all', installed: 'all' },
    isLoading: false,
    isLoadingMore: false,
    error: null,
    loadMoreError: null,
    selectedId: null,
    selectedOwner: null,
    detail: null,
    isDetailLoading: false,
    detailError: null,
    detailCache: new Map(),
    activeFilePath: null,
    fileCache: new Map(),
    installingIds: new Set(),
    installError: null,
  })
})

describe('marketStore list', () => {
  it('deduplicates each page by publisher and stops at a repeated cursor', async () => {
    const alice = makeSkill()
    const bob = makeSkill({ author: { handle: 'bob' } })
    mockedApi.list.mockResolvedValueOnce(listResponse([alice, alice], 'next'))
      .mockResolvedValueOnce(listResponse([alice, bob, bob], 'next'))
    await useMarketStore.getState().fetchList()
    await useMarketStore.getState().loadMore()
    expect(useMarketStore.getState().items).toEqual([alice, bob])
    expect(useMarketStore.getState().nextCursor).toBeNull()
    await useMarketStore.getState().loadMore()
    expect(mockedApi.list).toHaveBeenCalledTimes(2)
  })

  it('fetches and stores items with source statuses', async () => {
    mockedApi.list.mockResolvedValue(listResponse([makeSkill()], 'cursor-1'))

    await useMarketStore.getState().fetchList({ reset: true })

    const state = useMarketStore.getState()
    expect(state.items).toHaveLength(1)
    expect(state.nextCursor).toBe('cursor-1')
    expect(state.sources.clawhub?.status).toBe('ok')
    expect(state.isLoading).toBe(false)
  })

  it('stores the error message when the request fails', async () => {
    mockedApi.list.mockRejectedValue(new Error('boom'))

    await useMarketStore.getState().fetchList({ reset: true })

    expect(useMarketStore.getState().error).toBe('boom')
    expect(useMarketStore.getState().isLoading).toBe(false)
  })

  it('appends deduplicated items on loadMore', async () => {
    const first = makeSkill({ id: 'clawhub:a', slug: 'a' })
    const dupe = makeSkill({ id: 'clawhub:a', slug: 'a' })
    const fresh = makeSkill({ id: 'skillhub:b', slug: 'b', source: 'skillhub' })
    useMarketStore.setState({ items: [first], nextCursor: 'next' })
    mockedApi.list.mockResolvedValue(listResponse([dupe, fresh], null))

    await useMarketStore.getState().loadMore()

    const state = useMarketStore.getState()
    expect(state.items.map((i) => i.id)).toEqual(['clawhub:a', 'skillhub:b'])
    expect(state.nextCursor).toBeNull()
  })

  it('does not loadMore without a cursor', async () => {
    await useMarketStore.getState().loadMore()
    expect(mockedApi.list).not.toHaveBeenCalled()
  })

  it('keeps a failed page out of the list-level error and off the catalogue', async () => {
    useMarketStore.setState({ items: [makeSkill()], nextCursor: 'next' })
    mockedApi.list.mockRejectedValue(new Error('page boom'))

    await useMarketStore.getState().loadMore()

    const state = useMarketStore.getState()
    // `error` blanks the catalogue behind a full-region failure panel; a page
    // that did not arrive must not do that to the pages that did.
    expect(state.loadMoreError).toBe('page boom')
    expect(state.error).toBeNull()
    expect(state.items).toHaveLength(1)
    expect(state.nextCursor).toBe('next')
    expect(state.isLoadingMore).toBe(false)
  })

  it('clears the load-more failure on a successful retry', async () => {
    useMarketStore.setState({ items: [makeSkill()], nextCursor: 'next', loadMoreError: 'page boom' })
    mockedApi.list.mockResolvedValue(listResponse([makeSkill({ id: 'skillhub:b', source: 'skillhub' })], null))

    await useMarketStore.getState().loadMore()

    expect(useMarketStore.getState().loadMoreError).toBeNull()
    expect(useMarketStore.getState().items).toHaveLength(2)
  })

  it('clears the load-more failure when the list is refetched', async () => {
    useMarketStore.setState({ items: [makeSkill()], nextCursor: 'next', loadMoreError: 'page boom' })
    mockedApi.list.mockResolvedValue(listResponse([makeSkill()]))

    await useMarketStore.getState().fetchList({ reset: true })

    expect(useMarketStore.getState().loadMoreError).toBeNull()
  })

  it('passes filters to the api', async () => {
    mockedApi.list.mockResolvedValue(listResponse([]))
    useMarketStore.setState({ filters: { source: 'skillhub', security: 'benign', installed: 'installed' } })

    await useMarketStore.getState().fetchList({ reset: true })

    expect(mockedApi.list).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'skillhub', security: 'benign', installed: 'installed' }),
    )
  })

  it('clears stale load-more state when a fresh list request starts', async () => {
    const stalePage = deferred<MarketListResponse>()
    useMarketStore.setState({ items: [makeSkill()], nextCursor: 'next' })
    mockedApi.list
      .mockImplementationOnce(() => stalePage.promise)
      .mockResolvedValueOnce(listResponse([makeSkill({ id: 'skillhub:fresh', source: 'skillhub' })]))

    const loadMorePromise = useMarketStore.getState().loadMore()
    await Promise.resolve()
    expect(useMarketStore.getState().isLoadingMore).toBe(true)

    const refreshPromise = useMarketStore.getState().fetchList({ reset: true })
    expect(useMarketStore.getState().isLoadingMore).toBe(false)
    await refreshPromise
    stalePage.resolve(listResponse([makeSkill({ id: 'clawhub:stale' })]))
    await loadMorePromise

    expect(useMarketStore.getState().isLoadingMore).toBe(false)
    expect(useMarketStore.getState().items.map((item) => item.id)).toEqual(['skillhub:fresh'])
  })

  it('does not let a late load-more response roll back a completed install', async () => {
    const page = deferred<MarketListResponse>()
    useMarketStore.setState({ items: [makeSkill()], nextCursor: 'next' })
    mockedApi.list.mockImplementationOnce(() => page.promise)
    mockedApi.install.mockResolvedValue({
      ok: true,
      installedPath: '/tmp/skills/demo',
      skill: makeSkill({ installState: 'installed', installedInfo: { dirName: 'demo' } }),
    })

    const loadMorePromise = useMarketStore.getState().loadMore()
    await useMarketStore.getState().install('clawhub:demo')
    page.resolve(listResponse([makeSkill(), makeSkill({ id: 'skillhub:new', source: 'skillhub' })]))
    await loadMorePromise

    expect(useMarketStore.getState().items.find((item) => item.id === 'clawhub:demo')?.installState).toBe('installed')
    expect(useMarketStore.getState().items.map((item) => item.id)).toContain('skillhub:new')
  })
})

describe('marketStore catalog and live scope', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mockedApi.list.mockResolvedValue(listResponse([]))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('opens on the curated catalog and passes scope and category through', async () => {
    mockedApi.list.mockResolvedValue({
      ...listResponse([makeSkill({ curated: true, category: 'dev' })]),
      scope: 'catalog',
      total: 398,
      categories: [{ key: 'dev', name: '开发编程', nameEn: 'Development', count: 40 }],
      catalogGeneratedAt: 1_780_000_000_000,
    })

    await useMarketStore.getState().fetchList({ reset: true })

    expect(mockedApi.list).toHaveBeenLastCalledWith(expect.objectContaining({ scope: 'catalog', category: 'all' }))
    const state = useMarketStore.getState()
    expect(state.total).toBe(398)
    expect(state.categories.map((c) => c.key)).toEqual(['dev'])
    expect(state.catalogGeneratedAt).toBe(1_780_000_000_000)

    useMarketStore.getState().setCategory('dev')
    expect(mockedApi.list).toHaveBeenLastCalledWith(expect.objectContaining({ scope: 'catalog', category: 'dev' }))
  })

  it('debounces catalog search and flushes it on Enter', async () => {
    useMarketStore.getState().setQuery('pdf')
    expect(mockedApi.list).not.toHaveBeenCalled()

    useMarketStore.getState().submitQuery()
    expect(mockedApi.list).toHaveBeenCalledTimes(1)
    expect(mockedApi.list).toHaveBeenLastCalledWith(expect.objectContaining({ scope: 'catalog', q: 'pdf' }))

    // The flushed debounce must not fire a second time.
    await vi.advanceTimersByTimeAsync(400)
    expect(mockedApi.list).toHaveBeenCalledTimes(1)
  })

  it('runs a typed catalog search after the debounce window', async () => {
    useMarketStore.getState().setQuery('p')
    useMarketStore.getState().setQuery('pd')
    await vi.advanceTimersByTimeAsync(300)

    expect(mockedApi.list).toHaveBeenCalledTimes(1)
    expect(mockedApi.list).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'pd' }))
  })

  it('switches to the live market explicitly, without the catalog category', () => {
    useMarketStore.setState({ query: 'pdf', category: 'dev' })

    useMarketStore.getState().searchAllMarkets()

    expect(useMarketStore.getState().scope).toBe('market')
    expect(useMarketStore.getState().liveQuery).toBe('pdf')
    expect(mockedApi.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ scope: 'market', q: 'pdf', category: undefined }),
    )
  })

  it('does not request while typing in live scope, only on Enter', async () => {
    useMarketStore.setState({ scope: 'market', query: 'pdf', liveQuery: 'pdf' })

    useMarketStore.getState().setQuery('pdf tools')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mockedApi.list).not.toHaveBeenCalled()

    useMarketStore.getState().submitQuery()
    expect(mockedApi.list).toHaveBeenCalledTimes(1)
    expect(mockedApi.list).toHaveBeenLastCalledWith(expect.objectContaining({ scope: 'market', q: 'pdf tools' }))
  })

  it('keeps paging the submitted live query, not the one still being typed', async () => {
    useMarketStore.setState({ scope: 'market', query: 'pdf edits', liveQuery: 'pdf', nextCursor: 'next' })

    await useMarketStore.getState().loadMore()

    expect(mockedApi.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ scope: 'market', q: 'pdf', cursor: 'next' }),
    )
  })

  it('returns to the catalog at once when the query is cleared', () => {
    useMarketStore.setState({ scope: 'market', query: 'pdf', liveQuery: 'pdf' })

    useMarketStore.getState().setQuery('')

    expect(useMarketStore.getState().scope).toBe('catalog')
    expect(useMarketStore.getState().liveQuery).toBe('')
    expect(mockedApi.list).toHaveBeenCalledTimes(1)
    expect(mockedApi.list).toHaveBeenLastCalledWith(expect.objectContaining({ scope: 'catalog', q: undefined }))
  })

  it('goes back to the catalog with the same query', () => {
    useMarketStore.setState({ scope: 'market', query: 'pdf', liveQuery: 'pdf', category: 'dev' })

    useMarketStore.getState().backToCatalog()

    expect(useMarketStore.getState().scope).toBe('catalog')
    expect(mockedApi.list).toHaveBeenLastCalledWith(expect.objectContaining({ scope: 'catalog', q: 'pdf', category: 'dev' }))
  })

  it('drops a catalog response that lands after switching to the live market', async () => {
    const catalogPage = deferred<MarketListResponse>()
    mockedApi.list
      .mockImplementationOnce(() => catalogPage.promise)
      .mockResolvedValueOnce({ ...listResponse([makeSkill({ id: 'skillhub:live', source: 'skillhub' })]), scope: 'market' })
    useMarketStore.setState({ query: 'pdf' })

    const catalogRequest = useMarketStore.getState().fetchList({ reset: true })
    useMarketStore.getState().searchAllMarkets()
    await vi.waitFor(() => expect(useMarketStore.getState().isLoading).toBe(false))
    catalogPage.resolve({ ...listResponse([makeSkill({ id: 'clawhub:stale' })]), scope: 'catalog', total: 1 })
    await catalogRequest

    expect(useMarketStore.getState().items.map((item) => item.id)).toEqual(['skillhub:live'])
    expect(useMarketStore.getState().total).toBeNull()
  })

  it('keeps the known category list when live results carry none', async () => {
    const categories = [{ key: 'dev', name: '开发编程', nameEn: 'Development', count: 40 }]
    useMarketStore.setState({ query: 'pdf', categories })

    useMarketStore.getState().searchAllMarkets()
    await vi.waitFor(() => expect(useMarketStore.getState().isLoading).toBe(false))

    expect(useMarketStore.getState().categories).toEqual(categories)
  })
})

describe('marketStore ClawHub owner pinning', () => {
  // ClawHub slugs are not unique: two publishers can both ship `pdf`.
  const fromAlice = makeDetail({ id: 'clawhub:pdf', slug: 'pdf', author: { handle: 'alice' }, summary: 'Alice pdf' })
  const fromBob = makeDetail({ id: 'clawhub:pdf', slug: 'pdf', author: { handle: 'bob' }, summary: 'Bob pdf' })

  it('deduplicates each page and its overlap without dropping another author or registry', async () => {
    const anonymous = makeSkill({ id: fromAlice.id, slug: 'pdf', author: { handle: '' } })
    const mirror = makeSkill({ id: 'skillhub:pdf', slug: 'pdf', source: 'skillhub', securityStatus: 'verified' })
    mockedApi.list
      .mockResolvedValueOnce(listResponse([fromAlice, fromAlice, anonymous], 'next'))
      .mockResolvedValueOnce(listResponse([fromAlice, fromBob, fromBob, mirror, mirror]))
    const store = useMarketStore.getState()
    await store.fetchList()
    expect(useMarketStore.getState().items).toEqual([fromAlice, anonymous])
    await store.loadMore()
    expect(useMarketStore.getState().items).toEqual([fromAlice, anonymous, fromBob, mirror])
  })

  it('does not cache or display a same-slug response from another owner', async () => {
    mockedApi.detail.mockResolvedValueOnce({ skill: fromBob, sourceStatus: { status: 'ok' } })
    await useMarketStore.getState().openDetail(fromAlice.id, 'alice')
    expect(useMarketStore.getState().detail).toBeNull()
    expect(useMarketStore.getState().detailCache.size).toBe(0)
    expect(useMarketStore.getState().isDetailLoading).toBe(false)
  })

  it('pins a resolved owner for subsequent detail reads even when the card lacked an owner', async () => {
    mockedApi.detail.mockResolvedValue({ skill: fromBob, sourceStatus: { status: 'ok' } })
    const store = useMarketStore.getState()
    await store.openDetail(fromBob.id)
    expect(useMarketStore.getState().selectedOwner).toBe('bob')
    await store.refreshDetail(fromBob.id)
    expect(mockedApi.detail).toHaveBeenLastCalledWith('clawhub', 'pdf', { owner: 'bob' })
  })

  it('keeps a pinned cache entry separate from an unpinned lookup of the same author', async () => {
    const pinned = { ...fromBob, version: '2.0', securityStatus: 'flagged' as const }
    mockedApi.detail
      .mockResolvedValueOnce({ skill: pinned, sourceStatus: { status: 'ok' } })
      .mockResolvedValueOnce({ skill: { ...fromBob, version: '1.0' }, sourceStatus: { status: 'ok' } })
    const store = useMarketStore.getState()
    await store.openDetail(fromBob.id, 'bob')
    await store.openDetail(fromBob.id)
    expect(useMarketStore.getState().detail?.version).toBe('1.0')
    await store.openDetail(fromBob.id, 'bob')
    expect(useMarketStore.getState().detail).toEqual(pinned)
    expect(mockedApi.detail).toHaveBeenCalledTimes(2)
  })

  it('keeps an install response off an unidentified same-slug row and its scan', async () => {
    const anonymous = makeSkill({ id: fromBob.id, slug: 'pdf', author: { handle: '' } })
    useMarketStore.setState({ items: [anonymous, fromBob] })
    mockedApi.install.mockResolvedValue({
      ok: true, installedPath: '/tmp/skills/pdf',
      skill: { ...fromBob, installState: 'installed', securityStatus: 'benign' },
    })
    await useMarketStore.getState().install(fromBob.id, 'bob')
    expect(useMarketStore.getState().items[0]).toEqual(anonymous)
    expect(useMarketStore.getState().items[1]?.installState).toBe('installed')
  })

  it('opens a ClawHub result pinned to the clicked card\'s owner', async () => {
    mockedApi.detail.mockResolvedValue({ skill: fromAlice, sourceStatus: { status: 'ok' } })

    await useMarketStore.getState().openDetail('clawhub:pdf', 'alice')

    expect(mockedApi.detail).toHaveBeenCalledWith('clawhub', 'pdf', { owner: 'alice' })
    expect(useMarketStore.getState().selectedOwner).toBe('alice')
  })

  it('never serves one owner\'s cached detail for the other owner\'s card', async () => {
    mockedApi.detail
      .mockResolvedValueOnce({ skill: fromAlice, sourceStatus: { status: 'ok' } })
      .mockResolvedValueOnce({ skill: fromBob, sourceStatus: { status: 'ok' } })

    await useMarketStore.getState().openDetail('clawhub:pdf', 'alice')
    useMarketStore.getState().backToList()
    await useMarketStore.getState().openDetail('clawhub:pdf', 'bob')

    expect(mockedApi.detail).toHaveBeenCalledTimes(2)
    expect(mockedApi.detail).toHaveBeenLastCalledWith('clawhub', 'pdf', { owner: 'bob' })
    expect(useMarketStore.getState().detail?.summary).toBe('Bob pdf')

    // Each owner keeps its own cache entry.
    useMarketStore.getState().backToList()
    await useMarketStore.getState().openDetail('clawhub:pdf', 'alice')
    expect(mockedApi.detail).toHaveBeenCalledTimes(2)
    expect(useMarketStore.getState().detail?.summary).toBe('Alice pdf')
  })

  it('keeps the owner when the open detail is refreshed', async () => {
    mockedApi.detail.mockResolvedValue({ skill: fromBob, sourceStatus: { status: 'ok' } })
    await useMarketStore.getState().openDetail('clawhub:pdf', 'bob')

    await useMarketStore.getState().refreshDetail('clawhub:pdf')

    expect(mockedApi.detail).toHaveBeenCalledTimes(2)
    expect(mockedApi.detail).toHaveBeenLastCalledWith('clawhub', 'pdf', { owner: 'bob' })
  })

  it('caches file contents per owner and passes the owner through', async () => {
    mockedApi.fileContent.mockImplementation(async (_source, _slug, path, owner) => ({
      file: { path, content: `# ${owner}`, language: 'markdown', size: 3, truncated: false },
    }))

    const alice = await useMarketStore.getState().fetchFileContent('clawhub:pdf', 'SKILL.md', 'alice')
    const bob = await useMarketStore.getState().fetchFileContent('clawhub:pdf', 'SKILL.md', 'bob')

    expect(alice.content).toBe('# alice')
    expect(bob.content).toBe('# bob')
    expect(mockedApi.fileContent).toHaveBeenCalledWith('clawhub', 'pdf', 'SKILL.md', 'alice')
    expect(mockedApi.fileContent).toHaveBeenCalledWith('clawhub', 'pdf', 'SKILL.md', 'bob')
  })

  it('installs the owner\'s skill, and only that card flips to installed', async () => {
    useMarketStore.setState({
      items: [
        makeSkill({ id: 'clawhub:pdf', slug: 'pdf', author: { handle: 'alice' } }),
        makeSkill({ id: 'clawhub:pdf', slug: 'pdf', author: { handle: 'bob' } }),
      ],
    })
    mockedApi.install.mockResolvedValue({
      ok: true,
      installedPath: '/tmp/skills/pdf',
      skill: makeSkill({ id: 'clawhub:pdf', slug: 'pdf', author: { handle: 'bob' }, installState: 'installed' }),
    })

    await useMarketStore.getState().install('clawhub:pdf', 'bob')

    expect(mockedApi.install).toHaveBeenCalledWith('clawhub:pdf', 'bob')
    expect(useMarketStore.getState().items.map((item) => [item.author.handle, item.installState])).toEqual([
      ['alice', 'installable'],
      ['bob', 'installed'],
    ])
  })

  it('marks a colliding publisher as unavailable once the install returns a directory', async () => {
    useMarketStore.setState({ items: [fromAlice, fromBob], detail: fromAlice })
    mockedApi.install.mockResolvedValue({
      ok: true, installedPath: '/tmp/skills/pdf',
      skill: { ...fromBob, installState: 'installed', installedInfo: { dirName: 'pdf', uninstallToken: 'a'.repeat(64) } },
    })
    await useMarketStore.getState().install('clawhub:pdf', 'bob')
    const { items, detail } = useMarketStore.getState()
    expect(items[0]).toMatchObject({ author: { handle: 'alice' }, notInstallableReason: 'name-conflict' })
    expect(items[1]).toMatchObject({ author: { handle: 'bob' }, installState: 'installed' })
    expect(detail?.installState).toBe('not-installable')
    expect(detail?.installedInfo).toBeUndefined()
  })

  it('retains the other publisher on a later page and drops stale installation details after list refresh', async () => {
    const alice = { ...fromAlice, installState: 'installed' as const, installedInfo: { dirName: 'pdf', uninstallToken: 'a'.repeat(64) } }
    useMarketStore.setState({
      items: [alice], nextCursor: 'next',
      detailCache: new Map([[marketSkillKey(alice.id, 'alice'), alice]]),
    })
    mockedApi.list.mockResolvedValueOnce(listResponse([fromAlice, fromBob]))
    await useMarketStore.getState().loadMore()
    expect(useMarketStore.getState().items.map(item => item.author.handle)).toEqual(['alice', 'bob'])
    mockedApi.list.mockResolvedValueOnce(listResponse([fromAlice, fromBob]))
    await useMarketStore.getState().fetchList()
    expect(useMarketStore.getState().detailCache.has(marketSkillKey(alice.id, 'alice'))).toBe(false)
  })

  it('rechecks an installable cache entry when the same release is now listed as installed', async () => {
    const cached = { ...fromBob, version: '1.0' }
    const installed = {
      ...cached, installState: 'installed' as const,
      installedInfo: { dirName: 'pdf', owner: 'bob', uninstallToken: 'b'.repeat(64) },
    }
    const refresh = deferred<Awaited<ReturnType<typeof marketApi.detail>>>()
    mockedApi.detail.mockReturnValueOnce(refresh.promise)
    mockedApi.list.mockResolvedValueOnce(listResponse([installed]))
    const store = useMarketStore.getState()
    const read = store.openDetail(cached.id, 'bob')
    await store.fetchList()
    refresh.resolve({ skill: cached, sourceStatus: { status: 'ok' } })
    await read
    store.backToList()

    mockedApi.detail.mockResolvedValueOnce({ skill: installed, sourceStatus: { status: 'ok' } })
    await store.openDetail(cached.id, 'bob')
    expect(mockedApi.detail).toHaveBeenCalledTimes(2)
    expect(useMarketStore.getState().detail).toBe(installed)
  })

  it.each(['success', 'failure'])('does not let a late detail refresh undo an offline uninstall (%s)', async outcome => {
    const confirmation = { owner: 'bob', uninstallToken: 'b'.repeat(64) }
    const stale = { ...fromBob, installState: 'installed' as const, installedInfo: { dirName: 'pdf', ...confirmation } }
    const key = marketSkillKey(stale.id, 'bob')
    useMarketStore.setState({
      selectedId: stale.id, selectedOwner: 'bob', detail: stale, items: [stale], detailCache: new Map([[key, stale]]),
    })
    const refresh = deferred<Awaited<ReturnType<typeof marketApi.detail>>>()
    mockedApi.detail.mockReturnValueOnce(refresh.promise)
    mockedApi.uninstall.mockResolvedValueOnce({ ok: true, removedPath: '/skills/pdf', skill: null })
    const store = useMarketStore.getState()
    const read = store.refreshDetail(stale.id)
    expect(await store.uninstall(stale.id, confirmation)).toBe(true)
    if (outcome === 'success') refresh.resolve({ skill: stale, sourceStatus: { status: 'ok' } })
    else refresh.reject(new Error('old connection'))
    await read

    const state = useMarketStore.getState()
    expect(state.detail?.installState).toBe('installable')
    expect(state.detail?.installedInfo).toBeUndefined()
    expect(state.items[0]?.installState).toBe('installable')
    expect(state.detailCache.has(key)).toBe(false)
    expect(state.detailError).toBeNull()
    expect(state.isDetailLoading).toBe(false)

    mockedApi.detail.mockResolvedValueOnce({ skill: fromBob, sourceStatus: { status: 'ok' } })
    await store.refreshDetail(stale.id)
    expect(useMarketStore.getState().detailCache.get(key)).toBe(fromBob)
  })

  it('keeps the new installation proof when a pre-install detail refresh finishes last', async () => {
    const detail = { ...fromBob, securityStatus: 'benign' as const }
    const installedInfo = { owner: 'bob', dirName: 'pdf', uninstallToken: 'b'.repeat(64) }
    const key = marketSkillKey(detail.id, 'bob')
    useMarketStore.setState({
      selectedId: detail.id, selectedOwner: 'bob', detail, items: [detail], detailCache: new Map([[key, detail]]),
    })
    const refresh = deferred<Awaited<ReturnType<typeof marketApi.detail>>>()
    mockedApi.detail.mockReturnValueOnce(refresh.promise)
    mockedApi.install.mockResolvedValueOnce({
      ok: true, installedPath: '/skills/pdf', skill: { ...detail, installState: 'installed', installedInfo },
    })
    const store = useMarketStore.getState()
    const read = store.refreshDetail(detail.id)
    expect(await store.install(detail.id, 'bob')).toBe(true)
    refresh.resolve({ skill: detail, sourceStatus: { status: 'ok' } })
    await read
    expect(useMarketStore.getState().detail).toMatchObject({ installState: 'installed', installedInfo })
    expect(useMarketStore.getState().detailCache.get(key)?.installedInfo).toEqual(installedInfo)
  })

  it('sends no owner for SkillHub, whose ids are unique', async () => {
    const skillhub = makeDetail({ id: 'skillhub:pdf', slug: 'pdf', source: 'skillhub', author: { handle: 'carol' } })
    mockedApi.detail.mockResolvedValue({ skill: skillhub, sourceStatus: { status: 'ok' } })

    expect(marketOwnerOf(skillhub)).toBeUndefined()
    await useMarketStore.getState().openDetail('skillhub:pdf', marketOwnerOf(skillhub))

    expect(mockedApi.detail).toHaveBeenCalledWith('skillhub', 'pdf', {})
    expect(useMarketStore.getState().selectedOwner).toBeNull()
  })

  it('takes the owner only from a ClawHub card with a handle', () => {
    expect(marketOwnerOf(makeSkill({ author: { handle: 'alice' } }))).toBe('alice')
    expect(marketOwnerOf(makeSkill({ author: { handle: '' } }))).toBeUndefined()
    expect(marketSkillKey('clawhub:pdf', 'alice')).toBe('clawhub:pdf@alice')
    expect(marketSkillKey('skillhub:pdf')).toBe('skillhub:pdf')
  })
})

describe('marketStore detail cache', () => {
  it('fetches detail once and serves the second open from cache', async () => {
    mockedApi.detail.mockResolvedValue({ skill: makeDetail(), sourceStatus: { status: 'ok' } })

    await useMarketStore.getState().openDetail('clawhub:demo')
    expect(useMarketStore.getState().detail?.id).toBe('clawhub:demo')

    useMarketStore.getState().backToList()
    await useMarketStore.getState().openDetail('clawhub:demo')

    expect(mockedApi.detail).toHaveBeenCalledTimes(1)
    expect(useMarketStore.getState().detail?.id).toBe('clawhub:demo')
  })

  it('records detailError on failure', async () => {
    mockedApi.detail.mockRejectedValue(new Error('down'))

    await useMarketStore.getState().openDetail('clawhub:demo')

    expect(useMarketStore.getState().detailError).toBe('down')
    expect(useMarketStore.getState().isDetailLoading).toBe(false)
  })

  it('ignores an old detail response after backing out and reopening the same skill', async () => {
    const first = deferred<{ skill: NormalizedSkillDetail; sourceStatus: { status: 'ok' } }>()
    const second = deferred<{ skill: NormalizedSkillDetail; sourceStatus: { status: 'ok' } }>()
    mockedApi.detail
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)

    const firstOpen = useMarketStore.getState().openDetail('clawhub:demo')
    useMarketStore.getState().backToList()
    const secondOpen = useMarketStore.getState().openDetail('clawhub:demo')

    second.resolve({
      skill: makeDetail({ description: '# New' }),
      sourceStatus: { status: 'ok' },
    })
    await secondOpen
    first.resolve({
      skill: makeDetail({ description: '# Old' }),
      sourceStatus: { status: 'ok' },
    })
    await firstOpen

    expect(useMarketStore.getState().detail?.description).toBe('# New')
  })
})

describe('marketStore file cache', () => {
  const file = { path: 'SKILL.md', language: 'markdown', truncated: false, size: 3, content: 'new' }
  const readCurrent = () => useMarketStore.getState().fetchFileContent('clawhub:demo', file.path, 'alice')

  beforeEach(() => {
    mockedApi.fileContent.mockReset()
  })

  it.each(['2.0', undefined])('keeps cached legacy files within one detail when the next version is %s', async version => {
    const detail = makeDetail({ version: version ? '1.0' : undefined })
    mockedApi.detail
      .mockResolvedValueOnce({ skill: detail, sourceStatus: { status: 'ok' } })
      .mockResolvedValueOnce({ skill: { ...detail, version }, sourceStatus: { status: 'ok' } })
    mockedApi.fileContent
      .mockResolvedValueOnce({ file: { ...file, content: 'old' } })
      .mockResolvedValueOnce({ file })
    const { openDetail, backToList, fetchFileContent } = useMarketStore.getState()
    const read = () => fetchFileContent(detail.id, file.path, 'alice')
    await openDetail(detail.id, 'alice')
    const first = await read()
    backToList()
    await openDetail(detail.id, 'alice')
    expect(await read()).toBe(first)
    await openDetail(detail.id, 'alice', true)
    expect((await read()).content).toBe('new')
    expect(mockedApi.fileContent).toHaveBeenCalledTimes(2)
  })

  it.each(['legacy upgrade', 'same review', 'captured reader'])('keeps a late read out of the current file cache on %s', async mode => {
    const detail = makeDetail({ version: '1.0', reviewId: mode === 'same review' ? 'current' : undefined })
    const pending = deferred<{ file: typeof file }>()
    mockedApi.fileContent.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ file })
    const { openDetail, fetchFileContent } = useMarketStore.getState()
    if (mode === 'captured reader') {
      mockedApi.detail.mockResolvedValueOnce({ skill: detail, sourceStatus: { status: 'ok' } })
      await openDetail(detail.id, 'alice')
    } else {
      useMarketStore.setState({ detail })
    }
    const earlier = fetchFileContent(detail.id, file.path, 'alice')
    if (mode === 'legacy upgrade') useMarketStore.setState({ detail: { ...detail, version: '2.0' } })
    expect(await readCurrent()).toBe(file)
    pending.resolve({ file: { ...file, content: 'late' } })
    await earlier
    expect(await readCurrent()).toBe(file)
    expect(mockedApi.fileContent).toHaveBeenCalledTimes(2)
  })

  it('retries after a current failure even if an older read of the path succeeds late', async () => {
    const detail = makeDetail({ reviewId: 'current' })
    const pending = deferred<{ file: typeof file }>()
    mockedApi.fileContent.mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ file })
    useMarketStore.setState({ detail })
    const earlier = readCurrent()
    await expect(readCurrent()).rejects.toThrow('offline')
    pending.resolve({ file: { ...file, content: 'late' } })
    await earlier
    expect(await readCurrent()).toBe(file)
    expect(mockedApi.fileContent).toHaveBeenCalledTimes(3)
  })

  it('reuses the same server review across a detail refresh', async () => {
    const detail = makeDetail({ reviewId: 'stable' })
    mockedApi.fileContent.mockResolvedValue({ file })
    useMarketStore.setState({ detail })
    await readCurrent()
    useMarketStore.setState({ detail: { ...detail } })
    expect(await readCurrent()).toBe(file)
    expect(mockedApi.fileContent).toHaveBeenCalledOnce()
  })

  it.each(['install', 'uninstall'])('invalidates cached and pending files only for the affected skill on %s', async action => {
    const confirmation = { owner: 'alice', uninstallToken: 'a'.repeat(64) }
    const detail = makeDetail({ reviewId: 'stable', securityStatus: 'benign' })
    const installed = makeDetail({
      ...detail, installState: 'installed', installedInfo: { dirName: 'demo', ...confirmation },
    })
    useMarketStore.setState({ detail: action === 'install' ? detail : installed })
    const pending = deferred<{ file: typeof file }>()
    const other = { ...file, content: 'unrelated' }
    const second = { ...file, path: 'other.md' }
    mockedApi.fileContent
      .mockResolvedValueOnce({ file: other })
      .mockResolvedValueOnce({ file: { ...file, content: 'old' } })
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ file })
      .mockResolvedValueOnce({ file: second })
    const { fetchFileContent, install, uninstall } = useMarketStore.getState()
    const readOther = () => fetchFileContent('clawhub:demo:extra', file.path, 'alice')
    const readSecond = () => fetchFileContent(detail.id, second.path, 'alice')
    expect(await readOther()).toBe(other)
    expect((await readCurrent()).content).toBe('old')
    const earlier = readSecond()
    if (action === 'install') {
      mockedApi.install.mockResolvedValueOnce({ ok: true, installedPath: '/skills/demo', skill: installed })
      expect(await install(detail.id, 'alice')).toBe(true)
    } else {
      mockedApi.uninstall.mockResolvedValueOnce({ ok: true, removedPath: '/skills/demo', skill: null })
      expect(await uninstall(detail.id, confirmation)).toBe(true)
    }
    pending.resolve({ file: { ...second, content: 'late' } })
    expect((await earlier).content).toBe('late')
    expect(await readCurrent()).toBe(file)
    expect(await readSecond()).toBe(second)
    expect(await readOther()).toBe(other)
    expect(mockedApi.fileContent).toHaveBeenCalledTimes(5)
  })

  it('does not serve a file from an earlier review of the same release', async () => {
    const detail = makeDetail({ version: '1.0', reviewId: 'first' })
    const file = { path: 'SKILL.md', language: 'markdown', truncated: false, size: 3 }
    mockedApi.fileContent
      .mockResolvedValueOnce({ file: { ...file, content: 'old' } })
      .mockResolvedValueOnce({ file: { ...file, content: 'new' } })
    useMarketStore.setState({ detail })
    const read = () => useMarketStore.getState().fetchFileContent(detail.id, file.path, 'alice')
    expect((await read()).content).toBe('old')
    useMarketStore.setState({ detail: { ...detail, reviewId: 'second' } })
    expect((await read()).content).toBe('new')
  })

  it('caches file content per skill+path', async () => {
    mockedApi.fileContent.mockResolvedValue({
      file: { path: 'SKILL.md', content: '# x', language: 'markdown', size: 3, truncated: false },
    })

    const first = await useMarketStore.getState().fetchFileContent('clawhub:demo', 'SKILL.md')
    const second = await useMarketStore.getState().fetchFileContent('clawhub:demo', 'SKILL.md')

    expect(first.content).toBe('# x')
    expect(second).toBe(first)
    expect(mockedApi.fileContent).toHaveBeenCalledTimes(1)
  })
})

describe('marketStore install/uninstall', () => {
  it.each(['flagged', 'unknown'] as const)('requires a check for %s scans from servers without review ids', async securityStatus => {
    const detail = makeDetail({ securityStatus })
    useMarketStore.setState({ detail })
    expect(await useMarketStore.getState().install(detail.id, 'alice')).toBe(false)
    expect(mockedApi.install).not.toHaveBeenCalled()
  })

  it('blocks an unchecked shortcut and a stale check for the current review before posting', async () => {
    const skill = makeDetail({
      id: 'skillhub:demo', source: 'skillhub', version: '1.0', reviewId: 'current', securityStatus: 'flagged',
    })
    useMarketStore.setState({ detailCache: new Map([[skill.id, skill]]) })
    const { install } = useMarketStore.getState()
    expect(await install(skill.id)).toBe(false)
    expect(await install(skill.id, undefined, { reviewId: 'old', acknowledged: true })).toBe(false)
    expect(await install(skill.id, undefined, { reviewId: 'current', acknowledged: false })).toBe(false)
    expect(mockedApi.install).not.toHaveBeenCalled()
  })

  it('marks the item installed in list and detail after a clean shortcut install', async () => {
    const detail = makeDetail({ securityStatus: 'benign' })
    useMarketStore.setState({
      items: [makeSkill()],
      detail,
      selectedId: detail.id,
      detailCache: new Map([[detail.id, detail]]),
    })
    mockedApi.install.mockResolvedValue({
      ok: true,
      installedPath: '/tmp/skills/demo',
      skill: makeSkill({ installState: 'installed', installedInfo: { dirName: 'demo' } }),
    })

    const ok = await useMarketStore.getState().install('clawhub:demo')

    expect(ok).toBe(true)
    const state = useMarketStore.getState()
    expect(state.items[0]!.installState).toBe('installed')
    expect(state.detail?.installState).toBe('installed')
    expect(state.detailCache.get('clawhub:demo')?.installState).toBe('installed')
    expect(state.installingIds.has('clawhub:demo')).toBe(false)
  })

  it('prevents concurrent installs of the same skill', async () => {
    useMarketStore.setState({ installingIds: new Set(['clawhub:demo']) })

    const ok = await useMarketStore.getState().install('clawhub:demo')

    expect(ok).toBe(false)
    expect(mockedApi.install).not.toHaveBeenCalled()
  })

  it('classifies install errors and clears the installing flag', async () => {
    useMarketStore.setState({ items: [makeSkill()] })
    mockedApi.install.mockRejectedValue(new ApiError(502, { error: 'MARKET_CHECKSUM_MISMATCH', message: 'bad hash' }))

    const ok = await useMarketStore.getState().install('clawhub:demo')

    expect(ok).toBe(false)
    const state = useMarketStore.getState()
    expect(state.installError?.kind).toBe('checksum')
    expect(state.installingIds.has('clawhub:demo')).toBe(false)
  })

  it('flips state back to installable after uninstall', async () => {
    useMarketStore.setState({ items: [makeSkill({ installState: 'installed' })] })
    mockedApi.uninstall.mockResolvedValue({
      ok: true,
      removedPath: '/tmp/skills/demo',
      skill: makeSkill({ installState: 'installable' }),
    })

    const confirmation = { owner: 'alice', uninstallToken: 'a'.repeat(64) }
    const ok = await useMarketStore.getState().uninstall('clawhub:demo', confirmation)

    expect(ok).toBe(true)
    expect(mockedApi.uninstall).toHaveBeenCalledWith('clawhub:demo', confirmation)
    expect(useMarketStore.getState().items[0]!.installState).toBe('installable')
  })

  it('rechecks an installed detail and never downgrades or retries an aborted token removal', async () => {
    const installed = makeDetail({
      installState: 'installed', installedInfo: { dirName: 'demo', owner: 'alice', uninstallToken: 'a'.repeat(64) },
    })
    const confirmation = { owner: 'alice', uninstallToken: 'b'.repeat(64) }
    const current = { ...installed, installedInfo: { dirName: 'demo', ...confirmation } }
    useMarketStore.setState({ detailCache: new Map([[marketSkillKey(installed.id, 'alice'), installed]]) })
    mockedApi.detail.mockResolvedValueOnce({ skill: current, sourceStatus: { status: 'ok' } })
    mockedApi.uninstall.mockRejectedValueOnce(new DOMException('Aborted', 'AbortError'))
    const store = useMarketStore.getState()
    await store.openDetail(installed.id, 'alice')
    expect(useMarketStore.getState().detail).toBe(current)
    expect(await Reflect.apply(store.uninstall, store, [installed.id, 'alice'])).toBe(false)
    expect(await store.uninstall(installed.id, { owner: 'alice', uninstallToken: '' })).toBe(false)
    expect(await store.uninstall(installed.id, confirmation)).toBe(false)
    expect(mockedApi.uninstall).toHaveBeenCalledExactlyOnceWith(installed.id, confirmation)
    expect(useMarketStore.getState().detail).toBe(current)
    expect(useMarketStore.getState().installingIds.has(installed.id)).toBe(false)
  })

  it('does not submit an ambiguous ClawHub uninstall', async () => {
    const store = useMarketStore.getState()
    // An older caller can still invoke the action with only a slug at runtime.
    expect(await Reflect.apply(store.uninstall, store, ['clawhub:demo'])).toBe(false)
    expect(await store.uninstall('clawhub:demo', { uninstallToken: 'a'.repeat(64) })).toBe(false)
    expect(mockedApi.uninstall).not.toHaveBeenCalled()
  })

  it.each(['offline', 'other owner'])('limits a late uninstall to the requested owner when the refresh returns %s', async mode => {
    const confirmation = { owner: 'alice', uninstallToken: 'a'.repeat(64) }
    const alice = makeDetail({ installState: 'installed', installedInfo: { dirName: 'demo', ...confirmation } })
    const bob = makeDetail({ author: { handle: 'bob' }, description: '# Bob', securityStatus: 'flagged' })
    const response = deferred<Awaited<ReturnType<typeof marketApi.uninstall>>>()
    mockedApi.uninstall.mockReturnValueOnce(response.promise)
    useMarketStore.setState({
      detail: alice, selectedId: alice.id, selectedOwner: 'alice', items: [bob, alice],
      detailCache: new Map([['clawhub:demo@alice', alice], ['clawhub:demo@bob', bob]]),
    })
    const pending = useMarketStore.getState().uninstall(alice.id, confirmation)
    expect(mockedApi.uninstall).toHaveBeenCalledExactlyOnceWith(alice.id, confirmation)
    await useMarketStore.getState().openDetail(bob.id, 'bob')
    response.resolve({
      ok: true, removedPath: '/test/demo',
      skill: mode === 'offline' ? null : { ...bob, name: 'Wrong response', securityStatus: 'benign' },
    })
    expect(await pending).toBe(true)
    const state = useMarketStore.getState()
    expect(state.detail).toBe(bob)
    expect(state.items[0]).toBe(bob)
    expect(state.detailCache.get('clawhub:demo@bob')).toBe(bob)
    expect(state.items[1]?.installState).toBe('installable')
    expect(state.detailCache.get('clawhub:demo@alice')?.installedInfo).toBeUndefined()
  })

  it('rechecks a same-name conflict on the next visit once the directory is free', async () => {
    const bob = makeDetail({ author: { handle: 'bob' }, version: '1.0' })
    const conflict = { ...bob, installState: 'not-installable' as const, notInstallableReason: 'name-conflict' as const }
    useMarketStore.setState({ detailCache: new Map([['clawhub:demo@bob', conflict]]) })
    mockedApi.uninstall.mockResolvedValue({ ok: true, removedPath: '/test/demo', skill: null })
    mockedApi.detail.mockResolvedValue({ skill: bob, sourceStatus: { status: 'ok' } })
    const confirmation = { owner: 'alice', uninstallToken: 'a'.repeat(64) }
    expect(await useMarketStore.getState().uninstall(bob.id, confirmation)).toBe(true)
    await useMarketStore.getState().openDetail(bob.id, 'bob')
    expect(mockedApi.detail).toHaveBeenCalledWith('clawhub', 'demo', { owner: 'bob' })
    expect(useMarketStore.getState().detail).toBe(bob)
  })

  it('refuses to assign a different publisher from the install response', async () => {
    const alice = makeSkill()
    const bob = makeSkill({ author: { handle: 'bob' } })
    useMarketStore.setState({ items: [alice, bob] })
    mockedApi.install.mockResolvedValue({
      ok: true, installedPath: '/test/demo', skill: { ...bob, installState: 'installed' },
    })
    expect(await useMarketStore.getState().install(alice.id, 'alice')).toBe(false)
    expect(useMarketStore.getState().items).toEqual([alice, bob])
  })

  it('keeps installed-state filters consistent after install and uninstall', async () => {
    useMarketStore.setState({
      items: [makeSkill()],
      filters: { source: 'all', security: 'all', installed: 'installable' },
    })
    mockedApi.install.mockResolvedValue({
      ok: true,
      installedPath: '/tmp/skills/demo',
      skill: makeSkill({ installState: 'installed', installedInfo: { dirName: 'demo' } }),
    })

    await useMarketStore.getState().install('clawhub:demo')
    expect(useMarketStore.getState().items).toEqual([])

    useMarketStore.setState({
      items: [makeSkill({ installState: 'installed', installedInfo: { dirName: 'demo' } })],
      filters: { source: 'all', security: 'all', installed: 'installed' },
    })
    mockedApi.uninstall.mockResolvedValue({
      ok: true,
      removedPath: '/tmp/skills/demo',
      skill: makeSkill({ installState: 'installable' }),
    })

    await useMarketStore.getState().uninstall('clawhub:demo', { owner: 'alice', uninstallToken: 'a'.repeat(64) })
    expect(useMarketStore.getState().items).toEqual([])
  })
})

describe('market installation identity', () => {
  const confirmation = { owner: 'alice', uninstallToken: 'a'.repeat(64) }
  const original = makeDetail({
    version: '2', installState: 'installed',
    installedInfo: { ...confirmation, dirName: 'demo', version: '1', installedAt: '2026-12-01' },
  })
  const removed = { ok: true, removedPath: '/fixture/demo', skill: null }

  beforeEach(() => {
    mockedApi.install.mockReset()
    mockedApi.uninstall.mockReset()
  })

  it.each([
    { ...confirmation, owner: 'bob' },
    { ...confirmation, uninstallToken: 'b'.repeat(64) },
  ])('rejects a proof outside the inspected installation for $owner before posting', async proof => {
    useMarketStore.setState({ items: [original], detail: original })
    expect(await useMarketStore.getState().uninstall(original.id, proof)).toBe(false)
    expect(mockedApi.uninstall).not.toHaveBeenCalled()
    expect(useMarketStore.getState().items).toEqual([original])
  })

  it('requires a new proof after a later list reports a reinstallation without a token', async () => {
    useMarketStore.setState({ items: [original], detail: original, selectedId: original.id, selectedOwner: 'alice' })
    const next = makeSkill({
      installState: 'installed', installedInfo: { dirName: 'demo', installedAt: '2026-12-02' },
    })
    mockedApi.list.mockResolvedValueOnce(listResponse([next]))
    await useMarketStore.getState().fetchList()
    expect(useMarketStore.getState().detail?.installedInfo).toEqual(next.installedInfo)
    expect(await useMarketStore.getState().uninstall(original.id, confirmation)).toBe(false)
    expect(mockedApi.uninstall).not.toHaveBeenCalled()
  })

  it.each(['success', 'failure'])('ignores a late install %s after returning to the same host', async result => {
    const listing = makeSkill({ version: '1' })
    useMarketStore.setState({ items: [listing] })
    const first = deferred<Awaited<ReturnType<typeof marketApi.install>>>()
    const second = deferred<Awaited<ReturnType<typeof marketApi.install>>>()
    mockedApi.install.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const old = useMarketStore.getState().install(listing.id, 'alice')
    endConnection()
    endConnection()
    useMarketStore.setState({ items: [listing] })
    const current = useMarketStore.getState().install(listing.id, 'alice')
    const receipt = { ok: true, installedPath: '/fixture/demo', skill: original }
    if (result === 'success') first.resolve(receipt)
    else first.reject(new Error('old connection'))
    expect(await old).toBe(false)
    expect(mockedApi.install).toHaveBeenCalledTimes(2)
    expect(useMarketStore.getState().items).toEqual([listing])
    expect(useMarketStore.getState().installingIds.has(listing.id)).toBe(true)
    expect(useMarketStore.getState().installError).toBeNull()
    second.resolve(receipt)
    expect(await current).toBe(true)
    expect(useMarketStore.getState().items[0]?.installedInfo).toEqual(original.installedInfo)
  })

  it('drops a late page and preview from the previous connection', async () => {
    const page = deferred<MarketListResponse>()
    const preview = deferred<Awaited<ReturnType<typeof marketApi.fileContent>>>()
    mockedApi.list.mockReturnValueOnce(page.promise)
    mockedApi.fileContent.mockReturnValueOnce(preview.promise)
    const store = useMarketStore.getState()
    const list = store.fetchList()
    const read = store.fetchFileContent(original.id, 'SKILL.md', 'alice')
    endConnection()
    page.resolve(listResponse([original]))
    preview.resolve({ file: { path: 'SKILL.md', content: 'old', size: 3, truncated: false, language: 'markdown' } })
    await expect(read).rejects.toMatchObject({ name: 'AbortError' })
    await list
    expect(useMarketStore.getState().items).toEqual([])
    expect(useMarketStore.getState().fileCache.size).toBe(0)
  })

  it.each([
    { author: { handle: 'bob' }, version: '1' },
    { author: { handle: 'alice' }, version: '2' },
  ])('rejects a SkillHub install receipt outside the reviewed release ($author.handle v$version)', async change => {
    const reviewed = makeDetail({
      id: 'skillhub:demo', source: 'skillhub', version: '1', reviewId: 'c'.repeat(64), securityStatus: 'flagged',
    })
    useMarketStore.setState({ items: [reviewed], selectedId: reviewed.id, detail: reviewed })
    mockedApi.install.mockResolvedValueOnce({
      ok: true, installedPath: '/fixture/demo',
      skill: { ...reviewed, ...change, installState: 'installed', installedInfo: { dirName: 'demo', version: change.version } },
    })
    const review = { reviewId: reviewed.reviewId, acknowledged: true }
    const accepted = await useMarketStore.getState().install(reviewed.id, undefined, review)
    expect(mockedApi.install).toHaveBeenCalledExactlyOnceWith(reviewed.id, undefined, review)
    expect(accepted).toBe(false)
    expect(useMarketStore.getState().items).toEqual([reviewed])
    expect(useMarketStore.getState().detail?.installState).toBe('installable')
  })

  it.each(['inspection', 'removal'])('keeps a reinstalled copy when the older removal races a fresh inspection (%s first)', async first => {
    const replacement = makeDetail({
      ...original,
      installedInfo: { dirName: 'demo', owner: 'alice', version: '2', installedAt: '2026-12-02', uninstallToken: 'b'.repeat(64) },
    })
    useMarketStore.setState({ items: [original], selectedId: original.id, selectedOwner: 'alice', detail: original })
    const post = deferred<Awaited<ReturnType<typeof marketApi.uninstall>>>()
    const read = deferred<Awaited<ReturnType<typeof marketApi.detail>>>()
    mockedApi.uninstall.mockReturnValueOnce(post.promise)
    mockedApi.detail.mockReturnValueOnce(read.promise)
    const store = useMarketStore.getState()
    const removal = store.uninstall(original.id, confirmation)
    const inspection = store.refreshDetail(original.id)
    if (first === 'removal') {
      post.resolve(removed)
      await removal
    }
    read.resolve({ skill: replacement, sourceStatus: { status: 'ok' } })
    await inspection
    if (first === 'inspection') {
      post.resolve(removed)
      await removal
    }
    const state = useMarketStore.getState()
    expect(state.detail?.installedInfo).toEqual(replacement.installedInfo)
    expect(state.items[0]?.installedInfo).toEqual(replacement.installedInfo)
    expect(state.detailCache.get(marketSkillKey(original.id, 'alice'))?.installedInfo).toEqual(replacement.installedInfo)
    expect(state.installingIds.has(original.id)).toBe(false)
  })

  it('keeps independent install and uninstall results when an earlier first page arrives last', async () => {
    const other = makeSkill({ id: 'skillhub:other', slug: 'other', source: 'skillhub', securityStatus: 'benign' })
    const extra = makeSkill({ id: 'clawhub:extra', slug: 'extra' })
    useMarketStore.setState({ items: [original, other] })
    const page = deferred<MarketListResponse>()
    const post = deferred<Awaited<ReturnType<typeof marketApi.uninstall>>>()
    mockedApi.list.mockReturnValueOnce(page.promise)
    mockedApi.uninstall.mockReturnValueOnce(post.promise)
    mockedApi.install.mockResolvedValueOnce({
      ok: true, installedPath: '/fixture/other', skill: { ...other, installState: 'installed', installedInfo: { dirName: 'other' } },
    })
    const store = useMarketStore.getState()
    const loading = store.fetchList({ reset: false })
    const removal = store.uninstall(original.id, confirmation)
    expect(await store.install(other.id)).toBe(true)
    post.resolve(removed)
    expect(await removal).toBe(true)
    page.resolve(listResponse([original, other, extra]))
    await loading
    expect(useMarketStore.getState().items.map(item => [item.id, item.installState])).toEqual([
      [original.id, 'installable'], [other.id, 'installed'], [extra.id, 'installable'],
    ])
  })
})

describe('classifyInstallError', () => {
  it('maps API error codes to error kinds', () => {
    expect(classifyInstallError(new ApiError(409, { error: 'MARKET_ALREADY_INSTALLED', message: 'x' })).kind).toBe('exists')
    expect(classifyInstallError(new ApiError(409, { error: 'MARKET_REVIEW_REQUIRED' })).kind).toBe('reviewRequired')
    expect(classifyInstallError(new ApiError(409, { error: 'MARKET_INSTALL_IN_PROGRESS', message: 'x' })).kind).toBe('exists')
    expect(classifyInstallError(new ApiError(422, { error: 'MARKET_NOT_INSTALLABLE', message: 'x' })).kind).toBe('notInstallable')
    expect(classifyInstallError(new ApiError(500, { error: 'MARKET_DISK_ERROR', message: 'x' })).kind).toBe('disk')
    expect(classifyInstallError(new ApiError(502, { error: 'MARKET_UPSTREAM_TIMEOUT', message: 'x' })).kind).toBe('network')
    expect(classifyInstallError(new Error('Request timed out after 120s')).kind).toBe('network')
    expect(classifyInstallError(new Error('weird')).kind).toBe('generic')
  })
})
