/**
 * Skills Market — aggregation service.
 *
 * The default `catalog` scope pages through the curated snapshot shipped with
 * the app (no network). The `market` scope merges the two upstream providers
 * into a single paginated feed with cross-source dedupe, per-source
 * health/degradation reporting, TTL caching (stale-while-error), and
 * locally-computed install state.
 */

import { createHash, createHmac, randomBytes } from 'node:crypto'
import * as fs from 'fs/promises'
import * as path from 'path'
import { getClaudeConfigHomeDir } from '../../../utils/envUtils.js'
import { marketCache, getSourceHealth, MARKET_TTL } from './cache.js'
import {
  catalogCategories,
  catalogClawhubOwners,
  catalogEntryFor,
  catalogEntryToSkill,
  filterCatalog,
  getCatalog,
} from './catalog/catalog.js'
import { clawhubProvider, setClawhubOwnerHints, withClawhubOwner } from './clawhubProvider.js'
import { skillhubProvider } from './skillhubProvider.js'
import {
  MARKET_LIMITS,
  MARKET_OWNER_PATTERN,
  MARKET_SOURCES,
  detectMarketLanguage,
  sanitizeDirName,
  skillId,
  type MarketFileContent,
  type MarketListResult,
  type MarketProvider,
  type MarketScope,
  type MarketSource,
  type NormalizedSkill,
  type NormalizedSkillDetail,
  type ProviderFileEntry,
  type ProviderListPage,
  type SourceStatusInfo,
} from './types.js'

export const MARKET_META_FILENAME = '.market-meta.json'

const providers: Record<MarketSource, MarketProvider> = {
  clawhub: clawhubProvider,
  skillhub: skillhubProvider,
}

// Catalog entries name an exact ClawHub owner; detail, files and install must
// resolve the same skill the card showed.
setClawhubOwnerHints(catalogClawhubOwners())

// ─── Cursor (opaque, merges both providers' pagination) ─────────────────────

type MergedCursor = Partial<Record<MarketSource, string>>

export function encodeCursor(cursor: MergedCursor): string | null {
  const keys = Object.keys(cursor)
  if (keys.length === 0) return null
  return Buffer.from(JSON.stringify(cursor), 'utf-8').toString('base64url')
}

export function decodeCursor(raw: string | null | undefined): MergedCursor | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf-8')) as MergedCursor
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const cursor: MergedCursor = {}
    for (const source of MARKET_SOURCES) {
      const value = parsed[source]
      if (typeof value === 'string' && value) cursor[source] = value
    }
    return cursor
  } catch {
    return undefined
  }
}

// ─── Install state annotation ────────────────────────────────────────────────

export function getMarketSkillsDir(): string {
  return path.join(getClaudeConfigHomeDir(), 'skills')
}

export type MarketMeta = {
  id: string
  source: MarketSource
  slug: string
  /** Old ClawHub markers have no publisher. They remain readable but cannot prove ownership. */
  owner?: string
  version?: string
  installedAt: string
  fileCount: number
  signatureVerified?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function parseMarketMeta(value: unknown): MarketMeta | null {
  if (!isRecord(value) || value.schemaVersion !== undefined) return null
  const { source: rawSource, owner, slug, id, installedAt, fileCount, version, signatureVerified } = value
  const source = MARKET_SOURCES.find(item => item === rawSource)
  if (source === undefined) return null
  if (typeof slug !== 'string' || !slug || !sanitizeDirName(slug)) return null
  if (id !== skillId(source, slug)) return null
  if (typeof installedAt !== 'string' || !installedAt) return null
  if (typeof fileCount !== 'number' || !Number.isInteger(fileCount) || fileCount < 0) return null

  // Project known fields for local detail and remote sync. Never write this projection back over a marker.
  const meta: MarketMeta = { id, source, slug, installedAt, fileCount }
  if (source === 'clawhub' && owner !== undefined) {
    if (typeof owner !== 'string' || !MARKET_OWNER_PATTERN.test(owner)) return null
    meta.owner = owner
  }
  if (version !== undefined) {
    if (typeof version !== 'string') return null
    meta.version = version
  }
  if (signatureVerified !== undefined) {
    if (typeof signatureVerified !== 'boolean') return null
    meta.signatureVerified = signatureVerified
  }
  return meta
}

export function matchesMarketInstall(meta: MarketMeta, id: string, owner?: string): boolean {
  return meta.id === id && (meta.source === 'skillhub' || (!!meta.owner && meta.owner === owner))
}

async function readMarketMarker(dirName: string) {
  try {
    if (sanitizeDirName(dirName) !== dirName) return null
    const root = getMarketSkillsDir()
    const dir = path.join(root, dirName)
    const marker = path.join(dir, MARKET_META_FILENAME)
    if (!(await fs.lstat(root)).isDirectory()) return null
    const directory = await fs.lstat(dir, { bigint: true })
    if (!directory.isDirectory()) return null
    const file = await fs.lstat(marker, { bigint: true })
    if (!file.isFile() || file.nlink !== 1n) return null
    const raw = await fs.readFile(marker)
    const meta = parseMarketMeta(JSON.parse(raw.toString('utf8')))
    if (!meta || sanitizeDirName(meta.slug) !== dirName) return null
    return { meta, dir, directory, file, raw }
  } catch {
    return null
  }
}

export async function readMarketMeta(dirName: string): Promise<MarketMeta | null> {
  return (await readMarketMarker(dirName))?.meta ?? null
}

// Only local skill detail issues confirmations. They expire on host restart and never enter the marker or sync.
const localInstallKey = randomBytes(32)

export async function readLocalMarketInstall(dirName: string) {
  const marker = await readMarketMarker(dirName)
  if (!marker) return null
  const entry = await fs.lstat(path.join(marker.dir, 'SKILL.md'), { bigint: true }).catch(() => null)
  if (!entry?.isFile() || entry.nlink !== 1n) return null
  // Reinstalling identical bytes must still invalidate an open confirmation.
  const instances = [marker.directory, marker.file, entry].map(stat =>
    [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, stat.size].join(':'))
  const instanceId = createHmac('sha256', localInstallKey)
    .update(JSON.stringify([marker.dir, ...instances]))
    .update(marker.raw)
    .digest('hex')
  return { skillRoot: marker.dir, marketMeta: marker.meta, localUninstall: { dirName, instanceId } }
}

async function targetExists(dirPath: string): Promise<boolean> {
  try {
    await fs.lstat(dirPath)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

/**
 * Computed fresh on every request (never cached): checks the local skills
 * directory for an existing install or a name conflict.
 */
export async function annotateInstallState<T extends NormalizedSkill>(skill: T): Promise<T> {
  const dirName = sanitizeDirName(skill.slug)
  if (!dirName) {
    return { ...skill, installState: 'not-installable', notInstallableReason: 'invalid-name' }
  }
  const target = path.join(getMarketSkillsDir(), dirName)
  if (!(await targetExists(target))) {
    return { ...skill, installState: 'installable', notInstallableReason: undefined, installedInfo: undefined }
  }
  const { readInstalledMarketMeta } = await import('./installationIdentity.js')
  const meta = await readInstalledMarketMeta(dirName)
  if (meta && matchesMarketInstall(meta, skillId(skill.source, skill.slug), skill.author.handle)) {
    return {
      ...skill,
      installState: 'installed',
      notInstallableReason: undefined,
      installedInfo: { version: meta.version, installedAt: meta.installedAt, dirName, owner: meta.owner },
    }
  }
  // Directory exists but was not installed from the market (or belongs to a
  // different skill) — refuse to overwrite it.
  return { ...skill, installState: 'not-installable', notInstallableReason: 'name-conflict', installedInfo: undefined }
}

/**
 * Install state for a whole page: one `readdir` of the skills directory, then
 * the per-skill check only for slugs that already have a directory (which is
 * where installed vs. name-conflict is decided).
 */
export async function annotateInstallStates<T extends NormalizedSkill>(items: T[]): Promise<T[]> {
  let existing: Set<string>
  try {
    existing = new Set(await fs.readdir(getMarketSkillsDir()))
  } catch {
    existing = new Set()
  }
  return Promise.all(items.map((item) => {
    const dirName = sanitizeDirName(item.slug)
    if (dirName && !existing.has(dirName)) {
      return { ...item, installState: 'installable' as const, notInstallableReason: undefined, installedInfo: undefined }
    }
    return annotateInstallState(item)
  }))
}

/** File-level installability checks — only possible once the file list is known. */
export function applyFileLimits(detail: NormalizedSkillDetail): NormalizedSkillDetail {
  const files = detail.files.map((f) => ({ ...f, tooBig: f.size > MARKET_LIMITS.maxFileSize }))
  const result: NormalizedSkillDetail = { ...detail, files }
  if (result.installState !== 'installable') return result
  if (files.length === 0 || !files.some((f) => f.path === 'SKILL.md')) {
    return { ...result, installState: 'not-installable', notInstallableReason: 'empty-file-list' }
  }
  if (files.length > MARKET_LIMITS.maxFileCount) {
    return { ...result, installState: 'not-installable', notInstallableReason: 'too-many-files' }
  }
  if (files.some((f) => f.tooBig) || result.totalSize > MARKET_LIMITS.maxTotalSize) {
    return { ...result, installState: 'not-installable', notInstallableReason: 'file-too-large' }
  }
  return result
}

// ─── Cross-source dedupe ─────────────────────────────────────────────────────

/**
 * Only merge descriptive fields for an identified mirror of the same release.
 * A registry's scan applies to its own files, even at the same version.
 */
export function dedupeSkills(items: NormalizedSkill[]): NormalizedSkill[] {
  const originals = new Map<string, NormalizedSkill>()
  // Provider pages are cached and reused by single-source searches.
  const page = items.map(item => ({ ...item }))
  for (const item of page) {
    if (item.source === 'clawhub' && item.author.handle) {
      originals.set(`${item.author.handle}/${item.slug}`, item)
    }
  }
  return page.filter(item => {
    const upstream = item.upstream
    if (item.source !== 'skillhub' || upstream?.source !== 'clawhub' || !upstream.owner) return true
    if (upstream.owner !== item.author.handle || typeof item.version !== 'string' || !item.version.trim()) return true
    const original = originals.get(`${upstream.owner}/${upstream.slug}`)
    if (!original || item.version !== original.version) return true

    original.mirrors = [...new Set([...(original.mirrors ?? []), item.id])]
    if (!original.iconUrl && item.iconUrl) original.iconUrl = item.iconUrl
    if (item.tags.length && original.tags.length === 0) original.tags = [...item.tags]
    return false
  })
}

// ─── List / search ───────────────────────────────────────────────────────────

export type MarketListParams = {
  q?: string
  /** Defaults to `catalog`. */
  scope?: MarketScope
  /** Catalog category key; ignored by the `market` scope. */
  category?: string
  source: 'all' | MarketSource
  security?: string
  installed?: 'all' | 'installed' | 'installable'
  cursor?: string
  limit: number
}

type ProviderOutcome = {
  page: ProviderListPage | null
  status: SourceStatusInfo
}

async function fetchProviderPage(
  source: MarketSource,
  params: { q?: string; cursor?: string; limit: number },
): Promise<ProviderOutcome> {
  const isSearch = Boolean(params.q)
  const cacheKey = isSearch
    ? `search:${source}:${params.q}:${params.cursor ?? ''}:${params.limit}`
    : `list:${source}:${params.cursor ?? ''}:${params.limit}`
  const ttl = isSearch ? MARKET_TTL.search : MARKET_TTL.list

  const cached = marketCache.get<ProviderListPage>(cacheKey)
  if (cached) {
    return { page: cached, status: { status: 'ok', fetchedAt: Date.now(), fromCache: true } }
  }

  try {
    const page = isSearch
      ? await providers[source].search({ q: params.q!, cursor: params.cursor, limit: params.limit })
      : await providers[source].list({ cursor: params.cursor, limit: params.limit })
    marketCache.set(cacheKey, page, ttl)
    return { page, status: { status: 'ok', fetchedAt: Date.now(), fromCache: false } }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // Stale-while-error: fall back to an expired cache entry when available.
    const stale = marketCache.getStale<ProviderListPage>(cacheKey)
    if (stale) {
      return {
        page: stale.value,
        status: { status: 'cached', fetchedAt: stale.storedAt, fromCache: true, error: message },
      }
    }
    return { page: null, status: { ...getSourceHealth(source), fromCache: false, error: message } }
  }
}

export async function listMarketSkills(params: MarketListParams): Promise<MarketListResult> {
  if (params.scope !== 'market') return listCatalogSkills(params)
  return listLiveMarketSkills(params)
}

async function listLiveMarketSkills(params: MarketListParams): Promise<MarketListResult> {
  const cursor = decodeCursor(params.cursor)
  const isFirstPage = !params.cursor
  const activeSources = params.source === 'all' ? MARKET_SOURCES : [params.source]

  const outcomes = new Map<MarketSource, ProviderOutcome>()
  await Promise.all(
    activeSources.map(async (source) => {
      // A source absent from a non-first-page cursor is exhausted.
      const providerCursor = cursor?.[source]
      if (!isFirstPage && !providerCursor) {
        outcomes.set(source, { page: { items: [] }, status: { status: 'ok', fromCache: true } })
        return
      }
      const limit = params.q && source === 'clawhub' ? MARKET_LIMITS.searchResultCap : params.limit
      outcomes.set(source, await fetchProviderPage(source, { q: params.q, cursor: providerCursor, limit }))
    }),
  )

  let merged: NormalizedSkill[] = []
  const nextCursor: MergedCursor = {}
  const sources = {} as Record<MarketSource, SourceStatusInfo>

  for (const source of MARKET_SOURCES) {
    const outcome = outcomes.get(source)
    if (!outcome) {
      sources[source] = { status: 'ok', fromCache: false }
      continue
    }
    sources[source] = outcome.status
    if (outcome.page) {
      merged.push(...outcome.page.items.map(withCachedSecurity))
      if (outcome.page.nextCursor) nextCursor[source] = outcome.page.nextCursor
    }
  }

  // A matching mirror can satisfy the filter independently of its original.
  if (params.security && params.security !== 'all') {
    merged = merged.filter((item) => item.securityStatus === params.security)
  }
  merged = dedupeSkills(merged)
  merged.sort((a, b) => b.stats.downloads - a.stats.downloads)
  merged = await annotateInstallStates(merged.map(markCurated))

  if (params.installed && params.installed !== 'all') {
    merged = merged.filter((item) =>
      params.installed === 'installed'
        ? item.installState === 'installed'
        : item.installState !== 'installed',
    )
  }

  return { scope: 'market', items: merged, nextCursor: encodeCursor(nextCursor), sources }
}

/**
 * Mark a live result that is a curated catalog skill. ClawHub slugs are shared
 * across owners, so a ClawHub result only counts when its owner is the one the
 * catalog pins. A response without an owner cannot establish that match.
 */
function markCurated(item: NormalizedSkill): NormalizedSkill {
  const entry = catalogEntryFor(item.source, item.slug)
  if (!entry) return item
  if (item.source === 'clawhub' && item.author.handle !== entry.owner) return item
  return { ...item, curated: true, featured: entry.featured === true ? true : undefined, category: entry.category }
}

// ─── Curated catalog ─────────────────────────────────────────────────────────

const CATALOG_CURSOR_PREFIX = 'catalog:'

/**
 * One page of the curated catalog.
 *
 * Everything is local, so every filter — security and installed included —
 * runs before pagination: a page is always full until the list is exhausted,
 * which keeps infinite scroll from stalling on a filtered-out page.
 */
export async function listCatalogSkills(params: MarketListParams): Promise<MarketListResult> {
  const catalog = getCatalog()
  let items = await annotateInstallStates(
    filterCatalog({ q: params.q, category: params.category, source: params.source })
      .map(catalogEntryToSkill)
      .map(withCachedSecurity),
  )
  if (params.security && params.security !== 'all') {
    items = items.filter((item) => item.securityStatus === params.security)
  }
  if (params.installed && params.installed !== 'all') {
    items = items.filter((item) =>
      params.installed === 'installed' ? item.installState === 'installed' : item.installState !== 'installed',
    )
  }
  const raw = params.cursor?.startsWith(CATALOG_CURSOR_PREFIX) ? params.cursor.slice(CATALOG_CURSOR_PREFIX.length) : ''
  const offset = Math.max(0, Number.parseInt(raw, 10) || 0)
  const end = offset + params.limit
  // Provenance of every catalog answer: one snapshot, read when it was generated.
  const status: SourceStatusInfo = { status: 'ok', fetchedAt: catalog.generatedAt, fromCache: true }
  return {
    scope: 'catalog',
    items: items.slice(offset, end),
    nextCursor: end < items.length ? `${CATALOG_CURSOR_PREFIX}${end}` : null,
    sources: { clawhub: status, skillhub: { ...status } },
    total: items.length,
    categories: catalogCategories(),
    catalogGeneratedAt: catalog.generatedAt,
  }
}

/**
 * Overlay the catalog's editorial fields on a live detail.
 *
 * Upstream stays authoritative for everything it owns (version, files,
 * security, stats); the catalog only adds what upstream does not have — the
 * category, the editor's pick, the reader-facing zh-CN summary, fallback tags
 * and the note explaining a flagged verdict the catalog accepted.
 */
export function withCatalogMetadata(detail: NormalizedSkillDetail, requestedOwner?: string): NormalizedSkillDetail {
  const entry = catalogEntryFor(detail.source, detail.slug)
  if (!entry) return detail
  if (detail.source === 'clawhub') {
    // Require the same publisher as the catalog card, just as in live lists.
    const owner = requestedOwner || detail.author.handle
    if (owner !== entry.owner) return detail
  }
  const summaryEn = detail.summary || entry.summaryEn
  return {
    ...detail,
    category: entry.category,
    featured: entry.featured === true ? true : undefined,
    curated: true,
    summary: entry.summary || detail.summary,
    ...(summaryEn ? { summaryEn } : {}),
    tags: detail.tags.length > 0 ? detail.tags : [...entry.tags],
    ...(detail.securityStatus === 'flagged' && entry.securityNote ? { securityNote: entry.securityNote } : {}),
  }
}

// ─── Detail / file content ───────────────────────────────────────────────────

/**
 * The ClawHub owner a request names (the card it came from). SkillHub slugs
 * are unique, so an owner there means nothing and is dropped.
 */
function requestOwner(source: MarketSource, owner: string | undefined): string | undefined {
  return source === 'clawhub' && owner ? owner : undefined
}

/** Run a whole detail/file/install operation pinned to the requested owner. */
export function withMarketOwner<T>(
  source: MarketSource,
  slug: string,
  owner: string | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  return withClawhubOwner(slug, requestOwner(source, owner), operation)
}

function ownerCacheSuffix(source: MarketSource, owner: string | undefined): string {
  const pinned = requestOwner(source, owner)
  return pinned ? `@${pinned}` : ''
}

/** Reuse a scan before filtering, without mutating cached pages or making per-card upstream requests. */
function withCachedSecurity(item: NormalizedSkill): NormalizedSkill {
  const owner = item.author.handle
  if (!owner || !item.version || item.securityStatus === 'flagged') return item
  const detail = marketCache.get<NormalizedSkillDetail>(`detail:${item.id}${ownerCacheSuffix(item.source, owner)}`)
  if (!detail || detail.author.handle !== owner || detail.version !== item.version) return item
  return { ...item, verified: detail.verified, securityStatus: detail.securityStatus, securityReports: detail.securityReports }
}

/** Exclude counters, expiring report links and local installation state from the review. */
export function marketReviewId(detail: NormalizedSkillDetail, files: ProviderFileEntry[] = detail.files): string {
  const manifest = files.map(file => [file.path, file.size, file.sha256]).sort()
  const reports = detail.securityReports?.map(report => [report.vendor, report.status, report.statusText, report.summary]).sort()
  return createHash('sha256').update(JSON.stringify([
    detail.id, detail.author.handle, detail.verified, detail.version, detail.securityStatus, reports,
    detail.description, detail.descriptionFrontmatter, manifest,
  ])).digest('hex')
}

export async function getMarketSkillDetail(
  source: MarketSource,
  slug: string,
  options: { owner?: string; fresh?: boolean; reviewedOwner?: string; cacheResult?: boolean } = {},
): Promise<{ skill: NormalizedSkillDetail; sourceStatus: SourceStatusInfo }> {
  const owner = requestOwner(source, options.owner)
  const cacheKey = `detail:${source}:${slug}${ownerCacheSuffix(source, owner)}`
  let detail = options.fresh ? undefined : marketCache.get<NormalizedSkillDetail>(cacheKey)
  let sourceStatus: SourceStatusInfo = { status: 'ok', fetchedAt: Date.now(), fromCache: true }

  if (!detail) {
    try {
      // Only an explicitly acknowledged publisher can stand in for an omitted
      // handle. Installation still checks the fresh review ID and manifest.
      const requireOwner = options.fresh && (!owner || owner !== options.reviewedOwner)
      const fetched = await withMarketOwner(source, slug, owner, () =>
        providers[source].detail(slug, { requireOwner }))
      detail = { ...fetched, reviewId: marketReviewId(fetched) }
      if (options.cacheResult !== false) marketCache.set(cacheKey, detail, MARKET_TTL.detail)
      sourceStatus = { status: 'ok', fetchedAt: Date.now(), fromCache: false }
    } catch (error) {
      if (options.fresh) throw error
      const stale = marketCache.getStale<NormalizedSkillDetail>(cacheKey)
      if (!stale) throw error
      detail = stale.value
      sourceStatus = {
        status: 'cached',
        fetchedAt: stale.storedAt,
        fromCache: true,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  const annotated = applyFileLimits(await annotateInstallState(withCatalogMetadata(detail, owner)))
  return { skill: annotated, sourceStatus }
}

export function isValidMarketFilePath(filePath: string): boolean {
  if (!filePath || filePath.length > 512) return false
  if (filePath.startsWith('/') || filePath.startsWith('\\')) return false
  if (filePath.includes('..') || filePath.includes('\0')) return false
  return true
}

export async function getMarketFileContent(
  source: MarketSource,
  slug: string,
  filePath: string,
  owner?: string,
): Promise<MarketFileContent> {
  const identity = `${source}:${slug}${ownerCacheSuffix(source, owner)}`
  const detail = marketCache.get<NormalizedSkillDetail>(`detail:${identity}`)
  const cacheKey = `file:${identity}:${detail?.reviewId ?? ''}:${filePath}`
  const cached = marketCache.get<MarketFileContent>(cacheKey)
  if (cached) return cached

  const fetched = await withMarketOwner(source, slug, owner, () => providers[source].fetchFile(slug, filePath))
  let content = fetched.content
  let truncated = false
  if (Buffer.byteLength(content, 'utf-8') > MARKET_LIMITS.previewTruncateBytes) {
    content = Buffer.from(content, 'utf-8').subarray(0, MARKET_LIMITS.previewTruncateBytes).toString('utf-8')
    truncated = true
  }
  const result: MarketFileContent = {
    path: filePath,
    content,
    language: detectMarketLanguage(filePath),
    size: fetched.size,
    truncated,
  }
  marketCache.set(cacheKey, result, MARKET_TTL.fileContent)
  return result
}

// ─── Status ──────────────────────────────────────────────────────────────────

export function getMarketStatus(): Record<MarketSource, SourceStatusInfo> {
  return {
    clawhub: getSourceHealth('clawhub'),
    skillhub: getSourceHealth('skillhub'),
  }
}

/** Look up a single skill (used by install) — detail path, bypassing list. */
export async function resolveMarketSkill(
  source: MarketSource,
  slug: string,
  owner?: string,
): Promise<NormalizedSkillDetail> {
  const { skill } = await getMarketSkillDetail(source, slug, { owner })
  return skill
}

export function marketSkillId(source: MarketSource, slug: string): string {
  return skillId(source, slug)
}
