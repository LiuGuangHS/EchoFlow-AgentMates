import { create } from 'zustand'
import { marketApi, type MarketUninstall } from '../api/market'
import { ApiError } from '../api/client'
import { connectionSignal, subscribeConnection } from '../api/connectionLifetime'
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
const pendingFileReads = new Map<string, FileRead>()

// Only the latest page can land. Keep installation changes made during that
// read so an old page can still contribute unrelated rows and its cursor.
type PageChanges = Map<string, (row: NormalizedSkill) => NormalizedSkill>
let pendingPage: PageChanges | null = null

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

function matchesInstalledFilter(skill: NormalizedSkill, filter: MarketInstalledFilter) {
  if (filter === 'installed') return skill.installState === 'installed'
  if (filter === 'installable') return skill.installState !== 'installed'
  return true
}

function appendSkills(current: NormalizedSkill[], page: NormalizedSkill[], changes: PageChanges, filter: MarketInstalledFilter) {
  const seen = new Set(current.map(marketKeyOf))
  const items = [...current]
  for (const row of page) {
    const skill = changes.get(row.id)?.(row) ?? row
    const key = marketKeyOf(skill)
    if (seen.has(key) || !matchesInstalledFilter(skill, filter)) continue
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
    const connection = connectionSignal()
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
      connection.throwIfAborted()
      const current = useMarketStore.getState()
      if (current.detailRequestId !== state.detailRequestId) throw new DOMException('Selection changed', 'AbortError')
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

type Installation = NonNullable<NormalizedSkill['installedInfo']>

// List responses normally omit the proof. A changed local version or install
// time still invalidates a proof, even if the catalog release has not changed.
export function differentInstallation(a: Installation, b: Installation): boolean {
  return a.dirName !== b.dirName ||
    (a.owner !== undefined && b.owner !== undefined && a.owner !== b.owner) ||
    (a.version !== undefined && b.version !== undefined && a.version !== b.version) ||
    (a.installedAt !== undefined && b.installedAt !== undefined && a.installedAt !== b.installedAt)
}

// SkillHub uses a bare id on the wire, even when its publisher has changed.
function samePublisher(a: NormalizedSkill, b: NormalizedSkill) {
  return marketKeyOf(a) === marketKeyOf(b) &&
    (!a.author.handle || !b.author.handle || a.author.handle === b.author.handle)
}

function sameInstalledCopy(a: NormalizedSkill | undefined, b: NormalizedSkill) {
  if (a === b) return true
  if (!a?.installedInfo || !b.installedInfo || !samePublisher(a, b)) return false
  const first = a.installedInfo
  const second = b.installedInfo
  if (first.uninstallToken && second.uninstallToken && first.uninstallToken !== second.uninstallToken) return false
  return !differentInstallation(first, second)
}

function reconcileDetail(detail: NormalizedSkillDetail | null, items: NormalizedSkill[]) {
  if (!detail) return null
  const card = items.find(item => samePublisher(item, detail))
  if (!card) {
    if (!items.some(item => item.id === detail.id && item.installState === 'installed')) return detail
    return { ...detail, installState: 'not-installable' as const, installedInfo: undefined, notInstallableReason: 'name-conflict' as const }
  }
  if (card.installState !== 'installed' && detail.installState !== 'installed') return detail
  if (sameInstalledCopy(card, detail)) return detail
  return { ...detail, installState: card.installState, installedInfo: card.installedInfo, notInstallableReason: card.notInstallableReason }
}

function installedCopy(state: MarketStore, id: string) {
  if (state.detail?.id === id && state.detail.installState === 'installed') return state.detail
  return state.items.find(item => item.id === id && item.installState === 'installed')
}

function matchesRemoval(state: MarketStore, id: string, confirmation: MarketUninstall) {
  const installed = installedCopy(state, id)
  if (!installed || confirmation.local) return true
  if (marketOwnerOf(installed) !== confirmation.owner) return false
  const info = installed.installedInfo
  // List-only callers can supply a proof separately. An open detail whose
  // proof was withdrawn needs another inspection before it can be removed.
  if (!info?.uninstallToken) return installed !== state.detail
  if (!canUninstallMarketSkill(installed)) return false
  if (info.uninstallToken === confirmation.uninstallToken) return true
  // Older hosts can refresh a detail's proof without identifying a new copy.
  // Keep the proof displayed at confirmation only while its listing still agrees.
  return state.items.some(item => item.installedInfo?.uninstallToken === confirmation.uninstallToken &&
    canUninstallMarketSkill(item) && sameMarketRelease(item, installed) &&
    !differentInstallation(item.installedInfo, info))
}

/** An operation updates only installation facts, never another release's author, scan or contents. */
function mergeSkillUpdate(
  state: MarketStore,
  updated: NormalizedSkill,
): Partial<MarketStore> {
  const installPatch = {
    installState: updated.installState,
    notInstallableReason: updated.notInstallableReason,
    installedInfo: updated.installedInfo,
  }
  function patchInstallation<T extends NormalizedSkill>(item: T): T {
    if (samePublisher(item, updated)) return { ...item, ...installPatch }
    if (updated.installedInfo && item.id === updated.id && item.installState !== 'not-installable') {
      return { ...item, installState: 'not-installable', notInstallableReason: 'name-conflict', installedInfo: undefined }
    }
    return item
  }
  pendingPage?.set(updated.id, patchInstallation)
  const items = state.items.map(patchInstallation).filter(item => matchesInstalledFilter(item, state.filters.installed))
  const patch: Partial<MarketStore> = {
    items,
    fileCache: invalidateSkillFiles(state.fileCache, updated.id),
    detail: state.detail && patchInstallation(state.detail),
  }
  let cache: Map<string, NormalizedSkillDetail> | null = null
  for (const [key, cached] of state.detailCache) {
    if (cached.id !== updated.id) continue
    cache ??= new Map(state.detailCache)
    if (samePublisher(cached, updated)) cache.set(key, { ...cached, ...installPatch })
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
  origin?: { before: MarketStore; local?: Installation },
): Partial<MarketStore> {
  const previous = installedCopy(origin?.before ?? state, id)
  const current = installedCopy(state, id)
  if (current && !sameInstalledCopy(previous, current)) return {}
  if (origin?.local && current?.installedInfo && differentInstallation(origin.local, current.installedInfo)) return {}
  const reset = <T extends NormalizedSkill>(skill: T): T => {
    if (skill.id !== id || (skill.installState !== 'installed' && skill.notInstallableReason !== 'name-conflict')) return skill
    if (skill.installState === 'installed' && owner && marketOwnerOf(skill) !== owner) return skill
    if (refreshed?.id === id && marketOwnerOf(refreshed) === owner && samePublisher(skill, refreshed)) {
      return {
        ...skill,
        installState: refreshed.installState,
        installedInfo: refreshed.installedInfo,
        notInstallableReason: refreshed.notInstallableReason,
      }
    }
    return { ...skill, installState: 'installable', installedInfo: undefined, notInstallableReason: undefined }
  }
  pendingPage?.set(id, row => {
    if (row.installState === 'installed' && previous && !sameInstalledCopy(previous, row)) return row
    if (origin?.local && row.installedInfo && differentInstallation(origin.local, row.installedInfo)) return row
    return reset(row)
  })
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
    const changes: PageChanges = new Map()
    pendingPage = changes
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
      if (pendingPage !== changes) return
      const state = get()
      const items = appendSkills([], result.items, changes, state.filters.installed)
      set({
        items,
        detail: reconcileDetail(state.detail, items),
        detailCache: new Map([...state.detailCache].filter(([, detail]) => changes.has(detail.id))),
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
      if (pendingPage !== changes) return
      set({ error: err instanceof Error ? err.message : String(err), isLoading: false })
    } finally {
      if (pendingPage === changes) pendingPage = null
    }
  },

  loadMore: async () => {
    const { nextCursor, isLoadingMore, isLoading } = get()
    if (!nextCursor || isLoadingMore || isLoading) return
    const changes: PageChanges = new Map()
    pendingPage = changes
    set({ isLoadingMore: true, loadMoreError: null })
    try {
      const result = await marketApi.list({ ...listParams(get()), cursor: nextCursor })
      if (pendingPage !== changes) return
      const state = get()
      const items = appendSkills(state.items, result.items, changes, state.filters.installed)
      set({
        items,
        detail: reconcileDetail(state.detail, items.slice(state.items.length)),
        nextCursor: result.nextCursor === nextCursor ? null : result.nextCursor,
        sources: result.sources,
        isLoadingMore: false,
        loadMoreError: null,
      })
    } catch (err) {
      if (pendingPage !== changes) return
      set({ loadMoreError: err instanceof Error ? err.message : String(err), isLoadingMore: false })
    } finally {
      if (pendingPage === changes) pendingPage = null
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
    const start = get()
    const seq = start.detailRequestId + 1
    // Only the open detail has a known owner; a refresh of anything else is unpinned.
    const owner = start.selectedId === id ? start.selectedOwner : null
    // Installation changes replace the affected detail without changing the
    // selection id used by the confirmation dialog and the operation receipt.
    const original = start.detail
    const isCurrent = () => {
      const state = get()
      return seq === state.detailRequestId && state.selectedId === id && state.selectedOwner === owner
    }
    set({ detailRequestId: seq, isDetailLoading: original?.id !== id, detailError: null })
    try {
      const result = await readMarketDetail(id, owner)
      if (!isCurrent()) return
      const state = get()
      // A read started during removal can see a replacement even when the
      // removal receipt got here first. A repeat of the removed proof is stale.
      const replacement = start.installingIds.has(id) && state.detail?.installState === 'installable' &&
        original?.installedInfo && result?.installedInfo && !sameInstalledCopy(original, result)
      if (state.detail !== original && !replacement) return
      const newerRows = state.items.filter(item => item.id === id && !start.items.includes(item))
      const detail = replacement ? result : reconcileDetail(result, newerRows)
      if (!detail) {
        set({ detail: null, isDetailLoading: false })
        return
      }
      const listed = state.items.find(item => samePublisher(item, detail))
      const changed = detail.installState === 'installed' ? !sameInstalledCopy(listed, detail) : listed?.installState === 'installed'
      const installation: Partial<MarketStore> = changed ? mergeSkillUpdate(state, detail) : {}
      const cache = new Map(installation.detailCache ?? state.detailCache)
      cache.set(marketSkillKey(id, owner), detail)
      set({ ...installation, ...displayedDetail(state, detail), detailCache: cache })
    } catch (err) {
      if (!isCurrent() || get().detail !== original) return
      set({
        detailError: err instanceof Error ? err.message : String(err),
        isDetailLoading: false,
      })
    }
  },

  fetchFileContent: createFileReader(),

  install: async (id, owner, review) => {
    const connection = connectionSignal()
    const before = get()
    const { installingIds } = before
    if (installingIds.has(id)) return false
    const detail = currentDetail(before, marketSkillKey(id, owner))
    const card = detail && before.items.find(item => sameMarketRelease(item, detail))
    const status = detail && marketSecurityStatus(card ?? detail, detail)
    const needsCheck = status === 'flagged' || status === 'unknown'
    if ((review && (!detail || review.reviewId !== detail.reviewId)) || (needsCheck && !review?.acknowledged)) {
      set({ installError: { id, owner, kind: 'reviewRequired', message: 'MARKET_REVIEW_REQUIRED' } })
      return false
    }
    const origin = before.detailRequestId
    set({ installingIds: new Set(installingIds).add(id), installError: null })
    try {
      if (connection.aborted) return false
      const result = review?.reviewId
        ? await marketApi.install(id, owner, review)
        : await marketApi.install(id, owner || undefined)
      if (connection.aborted) return false
      const state = get()
      const next = new Set(state.installingIds)
      next.delete(id)
      const skill = result.skill
      const publisher = marketOwnerOf(skill)
      const changedRelease = review && detail && (
        detail.source !== skill.source || detail.slug !== skill.slug ||
        (detail.author.handle && detail.author.handle !== skill.author.handle) ||
        (detail.version && (detail.version !== skill.version ||
          (skill.installedInfo?.version && detail.version !== skill.installedInfo.version)))
      )
      if (!result.ok || skill.installState !== 'installed' || skill.id !== id || changedRelease ||
          (owner && publisher !== owner) || (skill.installedInfo?.owner && skill.installedInfo.owner !== publisher)) {
        set({ installingIds: next, ...(origin === state.detailRequestId && {
          installError: { id, owner, kind: 'reviewRequired', message: 'MARKET_REVIEW_REQUIRED' },
        }) })
        return false
      }
      const current = installedCopy(state, id)
      if (current && current !== installedCopy(before, id) && !sameInstalledCopy(current, skill)) {
        set({ installingIds: next })
        return false
      }
      set({ installingIds: next, ...mergeSkillUpdate(state, skill) })
      return true
    } catch (err) {
      if (connection.aborted) return false
      const state = get()
      const next = new Set(state.installingIds)
      next.delete(id)
      const classified = classifyInstallError(err)
      set({ installingIds: next, ...(origin === state.detailRequestId && { installError: { id, owner, ...classified } }) })
      return false
    }
  },

  uninstall: async (id, confirmation) => {
    const connection = connectionSignal()
    const before = get()
    const { installingIds } = before
    const owner = confirmation?.owner
    if (!confirmation?.uninstallToken || installingIds.has(id) || (id.startsWith('clawhub:') && !owner)) return false
    if (!matchesRemoval(before, id, confirmation)) return false
    const origin = before.detailRequestId
    set({ installingIds: new Set(installingIds).add(id), installError: null })
    try {
      if (connection.aborted) return false
      const result = await marketApi.uninstall(id, confirmation)
      if (connection.aborted) return false
      const state = get()
      const next = new Set(state.installingIds)
      next.delete(id)
      if (!result.ok) {
        set({ installingIds: next })
        return false
      }
      set({ installingIds: next, ...mergeMarketRemoval(state, id, owner, result.skill, { before }) })
      return true
    } catch (err) {
      if (connection.aborted) return false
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

subscribeConnection(() => {
  cancelSearchDebounce()
  pendingPage = null
  pendingFileReads.clear()
  useMarketStore.setState({
    ...useMarketStore.getInitialState(),
    detailRequestId: useMarketStore.getState().detailRequestId + 1,
  })
})
