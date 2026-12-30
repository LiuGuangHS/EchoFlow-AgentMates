import { create } from 'zustand'
import { marketApi, type MarketUninstall } from '../api/market'
import { ApiError } from '../api/client'
import type {
  MarketCategory,
  MarketFileContent,
  MarketInstalledFilter,
  MarketInstallReview,
  MarketScope,
  MarketSecurityFilter,
  MarketSource,
  MarketSourceFilter,
  NormalizedSkill,
  NormalizedSkillDetail,
  SecurityStatus,
  SourceStatusInfo,
} from '../types/market'

export type MarketInstallErrorKind = 'network' | 'checksum' | 'exists' | 'disk' | 'notInstallable' | 'reviewRequired' | 'generic'

export type MarketFilters = {
  source: MarketSourceFilter
  security: MarketSecurityFilter
  installed: MarketInstalledFilter
}

const PAGE_SIZE = 24
const SEARCH_DEBOUNCE_MS = 300

type InstallError = { kind: MarketInstallErrorKind; message: string }

export function classifyInstallError(error: unknown): InstallError {
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof ApiError) {
    const code =
      error.body && typeof error.body === 'object' && 'error' in error.body
        ? String((error.body as { error?: unknown }).error)
        : ''
    if (code === 'MARKET_CHECKSUM_MISMATCH') return { kind: 'checksum', message }
    if (code === 'MARKET_ALREADY_INSTALLED' || code === 'MARKET_INSTALL_IN_PROGRESS') {
      return { kind: 'exists', message }
    }
    if (code === 'MARKET_REVIEW_REQUIRED') return { kind: 'reviewRequired', message }
    if (code === 'MARKET_NOT_INSTALLABLE') return { kind: 'notInstallable', message }
    if (code === 'MARKET_DISK_ERROR') return { kind: 'disk', message }
    if (code.startsWith('MARKET_UPSTREAM')) return { kind: 'network', message }
    return { kind: 'generic', message }
  }
  if (message.toLowerCase().includes('timed out') || message.toLowerCase().includes('fetch')) {
    return { kind: 'network', message }
  }
  return { kind: 'generic', message }
}

type FileRead = {
  id: string
  revision: string | NormalizedSkillDetail | undefined
}

type MarketStore = {
  items: NormalizedSkill[]
  nextCursor: string | null
  sources: Partial<Record<MarketSource, SourceStatusInfo>>
  /**
   * `catalog` is the curated snapshot the server ships (no network); `market`
   * searches both registries live. The home page opens on the catalog, and the
   * live search is only ever entered on purpose.
   */
  scope: MarketScope
  /** Catalog category key, or `'all'`. Only sent in catalog scope. */
  category: string
  /** Catalog scope: matches across all pages. `null` when the server sent none. */
  total: number | null
  /** Catalog category bar, kept across scope switches so it never flickers. */
  categories: MarketCategory[]
  catalogGeneratedAt: number | null
  /** What the search box holds right now. */
  query: string
  /**
   * The query a live search was last *submitted* with. Live search runs on
   * Enter only, so the box may already hold something else — and the next
   * page must keep paging the search the reader actually asked for.
   */
  liveQuery: string
  filters: MarketFilters
  isLoading: boolean
  isLoadingMore: boolean
  error: string | null
  /**
   * Kept apart from `error`: the list is scrolled by an observer now, so a
   * failed page must not blank the catalogue behind a full-region error, and
   * must not leave the observer re-firing into the same failure forever. The
   * next page is only retried when the user asks for it.
   */
  loadMoreError: string | null

  selectedId: string | null
  /** A cached reopen is a new selection even when it returns the same detail object. */
  detailRequestId: number
  /** ClawHub owner the open detail is pinned to; refreshes and file reads reuse it. */
  selectedOwner: string | null
  detail: NormalizedSkillDetail | null
  isDetailLoading: boolean
  detailError: string | null
  /** Keyed by the requested id and owner. An unpinned lookup has its own entry. */
  detailCache: Map<string, NormalizedSkillDetail>

  activeFilePath: string | null
  fileCache: Map<string, FileRead & { file: MarketFileContent }>

  installingIds: Set<string>
  installError: (InstallError & { id: string; owner?: string }) | null

  fetchList: (options?: { reset?: boolean }) => Promise<void>
  loadMore: () => Promise<void>
  /**
   * Catalog scope searches as the reader types (debounced, local server only).
   * Live scope never does: each keystroke would be two upstream requests.
   * An emptied box always returns to the catalog at once.
   */
  setQuery: (q: string) => void
  /** Enter in the search box: flushes the catalog debounce, or runs the live search. */
  submitQuery: () => void
  /** The explicit "search all markets for q" action. */
  searchAllMarkets: () => void
  backToCatalog: () => void
  setCategory: (category: string) => void
  setFilter: <K extends keyof MarketFilters>(key: K, value: MarketFilters[K]) => void
  /** Pass false to show a blocked inline review, true to force a fresh lookup. */
  openDetail: (id: string, owner?: string, refresh?: boolean) => Promise<void>
  /** Re-reads the open detail, pinned to the owner it was opened with. */
  refreshDetail: (id: string) => Promise<void>
  /** Fetch a file's content with session-level caching. Throws on failure. */
  fetchFileContent: (id: string, path: string, owner?: string) => Promise<MarketFileContent>
  install: (id: string, owner?: string, review?: MarketInstallReview) => Promise<boolean>
  uninstall: (id: string, confirmation: MarketUninstall) => Promise<boolean>
  backToList: () => void
}

let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null
let listRequestSeq = 0
const pendingFileReads = new Map<string, FileRead>()

function listParams(state: MarketStore) {
  const catalog = state.scope === 'catalog'
  const q = (catalog ? state.query : state.liveQuery).trim()
  return {
    scope: state.scope,
    category: catalog ? state.category : undefined,
    q: q || undefined,
    source: state.filters.source,
    security: state.filters.security,
    installed: state.filters.installed,
    limit: PAGE_SIZE,
  }
}

function cancelSearchDebounce() {
  if (searchDebounceTimer) clearTimeout(searchDebounceTimer)
  searchDebounceTimer = null
}

/**
 * The publisher a ClawHub read has to be pinned to. ClawHub slugs are not
 * unique — two owners can both publish `pdf` — so `id` alone can open, preview
 * or install a different skill than the card the reader clicked. SkillHub ids
 * are unique and never carry one.
 */
export function marketOwnerOf(skill: Pick<NormalizedSkill, 'source' | 'author'> | null | undefined): string | undefined {
  if (!skill || skill.source !== 'clawhub') return undefined
  return skill.author?.handle || undefined
}

/** Cache identity of one skill: the id, narrowed by owner when there is one. */
export function marketSkillKey(id: string, owner?: string | null): string {
  return owner && id.startsWith('clawhub:') ? `${id}@${owner}` : id
}

export function marketKeyOf(skill: NormalizedSkill): string {
  return marketSkillKey(skill.id, marketOwnerOf(skill))
}

/** SkillHub lookups use only a slug, but its publisher still identifies a reviewed release. */
export function sameMarketRelease(skill: NormalizedSkill, detail: NormalizedSkill): boolean {
  return skill === detail || (
    skill.id === detail.id && skill.source === detail.source && skill.slug === detail.slug &&
    !!skill.author.handle && skill.author.handle === detail.author.handle &&
    !!skill.version && skill.version === detail.version
  )
}

function invalidateSkillFiles(cache: MarketStore['fileCache'], id: string) {
  // An installation change invalidates every publisher of this skill, even
  // when the server review stays the same and a file read is still pending.
  for (const [key, read] of pendingFileReads) {
    if (read.id === id) pendingFileReads.delete(key)
  }
  return new Map([...cache].filter(([, entry]) => entry.id !== id))
}

function scanStatus(skill: NormalizedSkill): SecurityStatus {
  if (skill.source !== 'skillhub' || skill.securityStatus === 'flagged') return skill.securityStatus
  const reports = skill.securityReports?.filter(report => !/^(queued|pending)$/i.test(report.status))
  if (reports?.some(report => !/^(clean|benign|safe)$/i.test(report.status))) return 'flagged'
  // Older live listings used publisher verification as their only scan signal.
  // Curated snapshots carry the final verdict without individual reports.
  if (!reports?.length && skill.securityStatus === 'verified' && (!skill.curated || skill.verified !== undefined)) return 'unknown'
  if (skill.securityReports?.length && !reports?.length) return 'unknown'
  return skill.securityStatus
}

export function marketSecurityStatus(skill: NormalizedSkill, detail?: NormalizedSkillDetail | null): SecurityStatus {
  const listed = scanStatus(skill)
  if (listed === 'flagged' || !detail || !sameMarketRelease(skill, detail)) return listed
  return scanStatus(detail)
}

/** The detail page and the card's inline confirmation must validate the same upstream response. */
export async function readMarketDetail(id: string, owner?: string | null): Promise<NormalizedSkillDetail | null> {
  const [source, ...slugParts] = id.split(':')
  const slug = slugParts.join(':')
  const { skill } = await marketApi.detail(source as MarketSource, slug, owner ? { owner } : {})
  const resolvedOwner = marketOwnerOf(skill)
  if (skill.id !== id || skill.source !== source || skill.slug !== slug || (owner && owner !== resolvedOwner)) return null
  if (skill.source === 'clawhub' && !resolvedOwner && skill.installState === 'installable') {
    return { ...skill, installState: 'not-installable', notInstallableReason: 'source-unavailable' }
  }
  return skill
}

function appendSkills(current: NormalizedSkill[], page: NormalizedSkill[]): NormalizedSkill[] {
  const seen = new Set(current.map(marketKeyOf))
  const items = [...current]
  for (const skill of page) {
    const key = marketKeyOf(skill)
    if (seen.has(key)) continue
    seen.add(key)
    items.push(skill)
  }
  return items
}

function currentDetail(state: MarketStore, key: string) {
  if (state.detail && marketKeyOf(state.detail) === key) return state.detail
  return state.detailCache.get(key)
}

function displayedDetail(state: MarketStore, detail: NormalizedSkillDetail) {
  // Reviewed releases remount the preview by reviewId. A legacy detail can
  // change without a version change, including when served from detailCache.
  return {
    detail,
    selectedOwner: marketOwnerOf(detail) ?? null,
    isDetailLoading: false,
    detailError: null,
    fetchFileContent: !detail.reviewId && state.detail !== detail ? createFileReader() : state.fetchFileContent,
  }
}

function fileRevision(state: MarketStore, identity: string) {
  const detail = currentDetail(state, identity)
  return detail?.reviewId || detail
}

function createFileReader(): MarketStore['fetchFileContent'] {
  return async (id, path, owner) => {
    const state = useMarketStore.getState()
    const identity = marketSkillKey(id, owner)
    const revision = fileRevision(state, identity)
    const key = JSON.stringify([identity, path])
    const cached = state.fileCache.get(key)
    if (cached && cached.revision === revision) return cached.file

    const [source, ...slugParts] = id.split(':')
    const request = { id, revision }
    pendingFileReads.set(key, request)
    try {
      const { file } = await marketApi.fileContent(source as MarketSource, slugParts.join(':'), path, owner || undefined)
      const current = useMarketStore.getState()
      if (pendingFileReads.get(key) === request && current.fetchFileContent === state.fetchFileContent &&
          fileRevision(current, identity) === revision) {
        const fileCache = new Map(current.fileCache)
        fileCache.set(key, { ...request, file })
        useMarketStore.setState({ fileCache })
      }
      return file
    } finally {
      if (pendingFileReads.get(key) === request) pendingFileReads.delete(key)
    }
  }
}

export function canUninstallMarketSkill(skill: NormalizedSkill): boolean {
  const info = skill.installedInfo
  if (skill.installState !== 'installed' || !info?.dirName || !info.uninstallToken) return false
  const owner = marketOwnerOf(skill)
  if (skill.source === 'clawhub' && !owner) return false
  return info.owner === undefined || info.owner === owner
}

/** An operation updates only installation facts, never another release's author, scan or contents. */
function mergeSkillUpdate(
  state: MarketStore,
  identity: string,
  updated: Pick<NormalizedSkill, 'id' | 'installState' | 'notInstallableReason' | 'installedInfo'>,
): Partial<MarketStore> {
  const installPatch = {
    installState: updated.installState,
    notInstallableReason: updated.notInstallableReason,
    installedInfo: updated.installedInfo,
  }
  function patchInstallation<T extends NormalizedSkill>(item: T): T {
    if (marketKeyOf(item) === identity) return { ...item, ...installPatch }
    if (updated.installedInfo && item.id === updated.id && item.installState !== 'not-installable') {
      return { ...item, installState: 'not-installable', notInstallableReason: 'name-conflict', installedInfo: undefined }
    }
    return item
  }
  const items = state.items
    .map(patchInstallation)
    .filter((item) => {
      if (state.filters.installed === 'installed') return item.installState === 'installed'
      if (state.filters.installed === 'installable') return item.installState !== 'installed'
      return true
    })
  const patch: Partial<MarketStore> = {
    items,
    fileCache: invalidateSkillFiles(state.fileCache, updated.id),
    detail: state.detail && patchInstallation(state.detail),
  }
  let cache: Map<string, NormalizedSkillDetail> | null = null
  for (const [key, cached] of state.detailCache) {
    if (cached.id !== updated.id) continue
    cache ??= new Map(state.detailCache)
    if (marketKeyOf(cached) === identity) cache.set(key, { ...cached, ...installPatch })
    else cache.delete(key)
  }
  if (cache) patch.detailCache = cache
  return patch
}

/** Removing one directory releases same-name conflicts without replacing a publisher's metadata. */
export function mergeMarketRemoval(
  state: MarketStore,
  id: string,
  owner?: string,
  refreshed?: NormalizedSkill | null,
): Partial<MarketStore> {
  const reset = <T extends NormalizedSkill>(skill: T): T => {
    if (skill.id !== id || (skill.installState !== 'installed' && skill.notInstallableReason !== 'name-conflict')) return skill
    if (skill.installState === 'installed' && owner && marketOwnerOf(skill) !== owner) return skill
    if (refreshed?.id === id && marketOwnerOf(refreshed) === owner && marketOwnerOf(skill) === owner) {
      return {
        ...skill,
        installState: refreshed.installState,
        installedInfo: refreshed.installedInfo,
        notInstallableReason: refreshed.notInstallableReason,
      }
    }
    return { ...skill, installState: 'installable', installedInfo: undefined, notInstallableReason: undefined }
  }
  const items = state.items.map(reset)
  return {
    items: state.filters.installed === 'installed' ? items.filter(item => item.installState === 'installed') : items,
    detail: state.detail && reset(state.detail),
    detailCache: new Map([...state.detailCache].filter(([, cached]) =>
      cached.id !== id || (cached === state.detail && cached.installState === 'installable' && marketOwnerOf(cached) !== owner))),
    fileCache: invalidateSkillFiles(state.fileCache, id),
  }
}

export const useMarketStore = create<MarketStore>((set, get) => ({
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
  detailRequestId: 0,
  selectedOwner: null,
  detail: null,
  isDetailLoading: false,
  detailError: null,
  detailCache: new Map(),

  activeFilePath: null,
  fileCache: new Map(),

  installingIds: new Set(),
  installError: null,

  fetchList: async ({ reset = true } = {}) => {
    const seq = ++listRequestSeq
    const params = listParams(get())
    set({
      isLoading: true,
      isLoadingMore: false,
      error: null,
      loadMoreError: null,
      ...(reset ? { items: [], nextCursor: null } : {}),
    })
    try {
      const result = await marketApi.list(params)
      if (seq !== listRequestSeq) return
      set({
        items: appendSkills([], result.items),
        detailCache: new Map(),
        nextCursor: result.nextCursor,
        sources: result.sources,
        total: result.total ?? null,
        // Live results carry no category list; keep the catalog's so going
        // back does not rebuild the chip row from nothing.
        ...(result.categories ? { categories: result.categories } : {}),
        ...(result.catalogGeneratedAt !== undefined ? { catalogGeneratedAt: result.catalogGeneratedAt } : {}),
        isLoading: false,
      })
    } catch (err) {
      if (seq !== listRequestSeq) return
      set({ error: err instanceof Error ? err.message : String(err), isLoading: false })
    }
  },

  loadMore: async () => {
    const { nextCursor, isLoadingMore, isLoading } = get()
    if (!nextCursor || isLoadingMore || isLoading) return
    const seq = listRequestSeq
    set({ isLoadingMore: true, loadMoreError: null })
    try {
      const result = await marketApi.list({ ...listParams(get()), cursor: nextCursor })
      if (seq !== listRequestSeq) return
      set({
        items: appendSkills(get().items, result.items),
        nextCursor: result.nextCursor,
        sources: result.sources,
        isLoadingMore: false,
        loadMoreError: null,
      })
    } catch (err) {
      if (seq !== listRequestSeq) return
      set({ loadMoreError: err instanceof Error ? err.message : String(err), isLoadingMore: false })
    }
  },

  setQuery: (q) => {
    cancelSearchDebounce()
    if (q.trim() === '') {
      const wasEmpty = get().scope === 'catalog' && get().query.trim() === ''
      set({ query: q, scope: 'catalog', liveQuery: '' })
      if (!wasEmpty) void get().fetchList({ reset: true })
      return
    }
    set({ query: q })
    if (get().scope !== 'catalog') return
    searchDebounceTimer = setTimeout(() => {
      searchDebounceTimer = null
      void get().fetchList({ reset: true })
    }, SEARCH_DEBOUNCE_MS)
  },

  submitQuery: () => {
    const { scope, query } = get()
    if (scope === 'catalog') {
      // Nothing pending means the list already reflects the box.
      if (!searchDebounceTimer) return
      cancelSearchDebounce()
      void get().fetchList({ reset: true })
      return
    }
    const q = query.trim()
    if (q === '') {
      get().backToCatalog()
      return
    }
    set({ liveQuery: q })
    void get().fetchList({ reset: true })
  },

  searchAllMarkets: () => {
    const q = get().query.trim()
    if (q === '') return
    cancelSearchDebounce()
    set({ scope: 'market', liveQuery: q })
    void get().fetchList({ reset: true })
  },

  backToCatalog: () => {
    cancelSearchDebounce()
    set({ scope: 'catalog', liveQuery: '' })
    void get().fetchList({ reset: true })
  },

  setCategory: (category) => {
    if (category === get().category) return
    set({ category })
    void get().fetchList({ reset: true })
  },

  setFilter: (key, value) => {
    set({ filters: { ...get().filters, [key]: value } })
    void get().fetchList({ reset: true })
  },

  openDetail: async (id, owner, refresh) => {
    const selectedOwner = id.startsWith('clawhub:') && owner ? owner : null
    const key = marketSkillKey(id, selectedOwner)
    const cached = get().detailCache.get(key)
    const card = get().items.find(item => marketKeyOf(item) === key)
    if (refresh && cached) {
      const detailCache = new Map(get().detailCache)
      detailCache.delete(key)
      set({ detailCache })
    }
    const selection = { selectedId: id, detailError: null, activeFilePath: null, installError: null }
    // Reopen a token-bearing installation only after inspecting its current files.
    const reusable = (cached?.installState === 'installable' && (!card || card.installState === cached.installState)) ||
      (refresh === false && cached?.installState === 'not-installable')
    if (!refresh && reusable && cached.id === id && (!selectedOwner || marketOwnerOf(cached) === selectedOwner) &&
        (!card || sameMarketRelease(card, cached))) {
      set({ ...selection, detailRequestId: get().detailRequestId + 1, ...displayedDetail(get(), cached) })
      return
    }
    set({ ...selection, selectedOwner, detail: null, isDetailLoading: true })
    await get().refreshDetail(id)
  },

  refreshDetail: async (id) => {
    const seq = get().detailRequestId + 1
    // Only the open detail has a known owner; a refresh of anything else is unpinned.
    const owner = get().selectedId === id ? get().selectedOwner : null
    // Installation changes replace the affected detail without changing the
    // selection id used by the confirmation dialog and the operation receipt.
    const original = get().detail
    const isCurrent = () => {
      const state = get()
      return seq === state.detailRequestId && state.selectedId === id && state.selectedOwner === owner &&
        state.detail === original
    }
    set({ detailRequestId: seq, isDetailLoading: original?.id !== id, detailError: null })
    try {
      const detail = await readMarketDetail(id, owner)
      if (!isCurrent()) return
      if (!detail) {
        set({ detail: null, isDetailLoading: false })
        return
      }
      const cache = new Map(get().detailCache)
      cache.set(marketSkillKey(id, owner), detail)
      set({ ...displayedDetail(get(), detail), detailCache: cache })
    } catch (err) {
      if (!isCurrent()) return
      set({
        detailError: err instanceof Error ? err.message : String(err),
        isDetailLoading: false,
      })
    }
  },

  fetchFileContent: createFileReader(),

  install: async (id, owner, review) => {
    const { installingIds } = get()
    if (installingIds.has(id)) return false
    const detail = currentDetail(get(), marketSkillKey(id, owner))
    const card = detail && get().items.find(item => sameMarketRelease(item, detail))
    const status = detail && marketSecurityStatus(card ?? detail, detail)
    const needsCheck = status === 'flagged' || status === 'unknown'
    if ((review && review.reviewId !== detail?.reviewId) || (needsCheck && !review?.acknowledged)) {
      set({ installError: { id, owner, kind: 'reviewRequired', message: 'MARKET_REVIEW_REQUIRED' } })
      return false
    }
    const origin = get().detailRequestId
    set({ installingIds: new Set(installingIds).add(id), installError: null })
    try {
      const result = review?.reviewId
        ? await marketApi.install(id, owner, review)
        : await marketApi.install(id, owner || undefined)
      const state = get()
      const next = new Set(state.installingIds)
      next.delete(id)
      const skill = result.skill
      const publisher = marketOwnerOf(skill)
      if (skill.id !== id || (owner && publisher !== owner) || (skill.installedInfo?.owner && skill.installedInfo.owner !== publisher)) {
        set({ installingIds: next, ...(origin === state.detailRequestId && {
          installError: { id, owner, kind: 'reviewRequired', message: 'MARKET_REVIEW_REQUIRED' },
        }) })
        return false
      }
      set({ installingIds: next, ...mergeSkillUpdate(state, marketKeyOf(skill), skill) })
      return true
    } catch (err) {
      const state = get()
      const next = new Set(state.installingIds)
      next.delete(id)
      const classified = classifyInstallError(err)
      set({ installingIds: next, ...(origin === state.detailRequestId && { installError: { id, owner, ...classified } }) })
      return false
    }
  },

  uninstall: async (id, confirmation) => {
    const { installingIds } = get()
    const owner = confirmation?.owner
    if (!confirmation?.uninstallToken || installingIds.has(id) || (id.startsWith('clawhub:') && !owner)) return false
    const origin = get().detailRequestId
    set({ installingIds: new Set(installingIds).add(id), installError: null })
    try {
      const result = await marketApi.uninstall(id, confirmation)
      const state = get()
      const next = new Set(state.installingIds)
      next.delete(id)
      set({ installingIds: next, ...mergeMarketRemoval(state, id, owner, result.skill) })
      return true
    } catch (err) {
      const state = get()
      const next = new Set(state.installingIds)
      next.delete(id)
      const classified = classifyInstallError(err)
      set({ installingIds: next, ...(origin === state.detailRequestId && { installError: { id, owner, ...classified } }) })
      return false
    }
  },

  backToList: () => {
    set({
      detailRequestId: get().detailRequestId + 1,
      selectedId: null,
      selectedOwner: null,
      detail: null,
      detailError: null,
      activeFilePath: null,
      installError: null,
    })
  },
}))
