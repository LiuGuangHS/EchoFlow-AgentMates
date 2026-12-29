/**
 * ClawHub provider (https://clawhub.ai)
 *
 * Endpoints (verified against the live API):
 *  - GET /api/v1/skills?limit=&cursor=&sort=downloads → {items, nextCursor}
 *  - GET /api/v1/search?q=                            → {results} (no pagination)
 *  - GET /api/v1/skills/{slug}                        → {skill, latestVersion, owner, metadata, moderation}
 *  - GET /api/v1/skills/{slug}/versions/{v}           → {version:{license, files[], security}}
 *  - GET /api/v1/skills/{slug}/file?path=             → raw file text
 *
 * Slugs are not unique: every per-skill endpoint accepts `?owner=`, and without
 * it a shared slug answers 409 AMBIGUOUS_SKILL_SLUG. See `clawhubOwnerFor`.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { parseFrontmatter } from '../../../utils/frontmatterParser.js'
import {
  getProviderBase,
  providerFetch,
  providerFetchJson,
  readResponseTextWithLimit,
} from './providerFetch.js'
import {
  detectMarketLanguage,
  MARKET_ERROR_CODES,
  MARKET_LIMITS,
  MARKET_OWNER_PATTERN,
  MarketUpstreamError,
  meaningfulChangelog,
  skillId,
  type MarketProvider,
  type NormalizedSkill,
  type NormalizedSkillDetail,
  type ProviderFileEntry,
  type ProviderListPage,
  type SecurityReport,
  type SecurityStatus,
} from './types.js'

type ClawhubIdentity = {
  slug: string
  ownerHandle?: string
  owner?: { handle?: string; displayName?: string; image?: string }
  version?: string | null
  latestVersion?: { version?: string }
}

type ClawhubListItem = ClawhubIdentity & {
  displayName?: string
  summary?: string
  description?: string
  topics?: string[]
  stats?: { downloads?: number; installs?: number; stars?: number }
  updatedAt?: number
  metadata?: unknown
}

type ClawhubSearchResult = ClawhubIdentity & {
  source?: string
  install?: { kind?: string }
  displayName?: string
  summary?: string
  downloads?: number
  updatedAt?: number
}

type ClawhubDetail = {
  skill: ClawhubListItem
  latestVersion?: { version?: string; license?: string; changelog?: string; createdAt?: number }
  owner?: { handle?: string; displayName?: string; image?: string }
  moderation?: unknown
}

type ClawhubVersionDetail = {
  skill?: ClawhubIdentity
  owner?: { handle?: string }
  version?: {
    version?: string
    license?: string
    files?: Array<{ path: string; size: number; sha256?: string; contentType?: string }>
    security?: ClawhubSecurity
  }
}

type ClawhubScanner = {
  status?: string
  normalizedStatus?: string
  recommendation?: string
  summary?: string
}

type ClawhubSecurity = {
  status?: string
  hasWarnings?: boolean
  virustotalUrl?: string
  scanners?: { vt?: ClawhubScanner; skillspector?: ClawhubScanner; llm?: ClawhubScanner }
}

/** Public skill pages; links shown to readers, independent of the API base override. */
const CLAWHUB_SITE = 'https://clawhub.ai'

// ClawHub slugs are not unique across owners. Every per-skill read is made for
// one owner, chosen in this order:
//  1. the owner one operation was explicitly run with (`withClawhubOwner`);
//  2. the owner the curated catalog pins for that slug (`setClawhubOwnerHints`);
//  3. an owner resolved earlier for the slug (remembered below).
// A pinned owner (1 or 2) is never widened: a 409 for it is an error. Without
// one, 409 AMBIGUOUS_SKILL_SLUG resolves to the first match (the primary
// listing) and that resolution is remembered.
const ownerCache = new Map<string, string>()

/** Owners the curated catalog pins: a catalog card names the exact skill it recommends. */
const ownerHints = new Map<string, string>()

/** The owner one detail/file/install operation was asked for. */
const requestedOwner = new AsyncLocalStorage<{ slug: string; owner: string }>()

export function setClawhubOwnerHints(hints: Iterable<readonly [string, string]>): void {
  ownerHints.clear()
  for (const [slug, owner] of hints) ownerHints.set(slug, owner)
}

export function getClawhubOwnerHints(): Array<[string, string]> {
  return [...ownerHints]
}

/** Run one operation pinned to `owner` for `slug`; without an owner it runs unpinned. */
export function withClawhubOwner<T>(slug: string, owner: string | undefined, operation: () => Promise<T>): Promise<T> {
  if (!owner) return operation()
  return requestedOwner.run({ slug, owner }, operation)
}

function pinnedClawhubOwner(slug: string): string | undefined {
  const requested = requestedOwner.getStore()
  if (requested?.slug === slug) return requested.owner
  return ownerHints.get(slug)
}

/** The owner a read of `slug` will use right now, if one is known before asking upstream. */
export function clawhubOwnerFor(slug: string): string | undefined {
  return pinnedClawhubOwner(slug) ?? ownerCache.get(slug)
}

async function clawhubFetch(url: URL, slug: string): Promise<Response> {
  const pinnedOwner = pinnedClawhubOwner(slug)
  const knownOwner = pinnedOwner ?? ownerCache.get(slug)
  if (knownOwner && !url.searchParams.has('owner')) {
    url.searchParams.set('owner', knownOwner)
  }
  const res = await providerFetch('clawhub', url.toString())
  if (res.status !== 409) return res

  const body = (await res.json().catch(() => null)) as
    | { code?: string; matches?: Array<{ ownerHandle?: string }> }
    | null
  // A pinned owner that still answers 409 is not a guess we may widen.
  const resolvedOwner = !pinnedOwner && body?.code === 'AMBIGUOUS_SKILL_SLUG'
    ? body.matches?.[0]?.ownerHandle
    : undefined
  if (!resolvedOwner) {
    throw new MarketUpstreamError('clawhub', MARKET_ERROR_CODES.upstreamError, `clawhub responded 409 for ${url.pathname}`)
  }
  ownerCache.set(slug, resolvedOwner)
  url.searchParams.set('owner', resolvedOwner)
  return providerFetch('clawhub', url.toString())
}

async function clawhubFetchJson<T>(url: URL, slug: string): Promise<T> {
  const res = await clawhubFetch(url, slug)
  if (!res.ok) {
    throw new MarketUpstreamError(
      'clawhub',
      res.status === 404 ? MARKET_ERROR_CODES.upstreamBadResponse : MARKET_ERROR_CODES.upstreamError,
      `clawhub responded ${res.status} for ${url.pathname}`,
    )
  }
  const text = await res.text()
  try {
    return JSON.parse(text) as T
  } catch {
    throw new MarketUpstreamError('clawhub', MARKET_ERROR_CODES.upstreamBadResponse, 'clawhub returned invalid JSON')
  }
}

/**
 * ClawHub's scan of one version: an overall status plus per-scanner verdicts
 * (VirusTotal, skillspector, an LLM review). The overall status decides the
 * badge; each scanner becomes its own report so the reader sees which one
 * objected and why.
 */
function mapSecurity(security?: ClawhubSecurity): {
  status: SecurityStatus
  reports: SecurityReport[]
} {
  if (!security?.status) return { status: 'unknown', reports: [] }
  const clean = security.status === 'clean'
  const reports: SecurityReport[] = [
    {
      vendor: 'clawhub-scan',
      status: security.status,
      statusText: clean
        ? security.hasWarnings ? 'Clean (with warnings)' : 'Clean'
        : `Scan status: ${security.status}`,
      reportUrl: security.virustotalUrl,
    },
  ]
  const scanners: Array<[string, ClawhubScanner | undefined]> = [
    ['VirusTotal', security.scanners?.vt],
    ['skillspector', security.scanners?.skillspector],
    ['LLM review', security.scanners?.llm],
  ]
  for (const [vendor, scanner] of scanners) {
    const status = scanner?.normalizedStatus || scanner?.status
    if (typeof status !== 'string' || !status) continue
    const recommendation = typeof scanner?.recommendation === 'string' ? scanner.recommendation : ''
    const summary = typeof scanner?.summary === 'string' && scanner.summary ? scanner.summary : undefined
    reports.push({
      vendor,
      status,
      statusText: recommendation ? `${status} · ${recommendation}` : status,
      ...(summary ? { summary } : {}),
      ...(vendor === 'VirusTotal' && security.virustotalUrl ? { reportUrl: security.virustotalUrl } : {}),
    })
  }
  return { status: clean ? 'benign' : 'flagged', reports }
}

function normalizeAuthor(item: ClawhubIdentity): NormalizedSkill['author'] {
  const handle = item.owner?.handle || item.ownerHandle
  if (typeof handle !== 'string' || !MARKET_OWNER_PATTERN.test(handle) ||
      (item.ownerHandle && item.ownerHandle !== handle)) return { handle: '' }
  return { handle, displayName: item.owner?.displayName, avatarUrl: item.owner?.image }
}

function releaseOf(item: ClawhubIdentity, latest?: string): string | undefined {
  const versions = [latest, item.latestVersion?.version, item.version].filter(Boolean)
  const version = versions[0]
  if (typeof version !== 'string' || !version.trim()) return undefined
  return versions.every(value => value === version) ? version : undefined
}

function normalizeListItem(item: ClawhubListItem): NormalizedSkill {
  return {
    id: skillId('clawhub', item.slug),
    source: 'clawhub',
    slug: item.slug,
    name: item.displayName || item.slug,
    summary: item.summary || '',
    author: normalizeAuthor(item),
    stats: {
      downloads: item.stats?.downloads ?? 0,
      installs: item.stats?.installs,
      stars: item.stats?.stars,
    },
    tags: Array.isArray(item.topics) ? item.topics.filter((t): t is string => typeof t === 'string') : [],
    version: releaseOf(item),
    updatedAt: item.updatedAt,
    securityStatus: 'unknown',
    installState: 'installable',
  }
}

function normalizeSearchResult(result: ClawhubSearchResult): NormalizedSkill {
  return {
    id: skillId('clawhub', result.slug),
    source: 'clawhub',
    slug: result.slug,
    name: result.displayName || result.slug,
    summary: result.summary || '',
    author: normalizeAuthor(result),
    version: releaseOf(result),
    stats: { downloads: result.downloads ?? 0 },
    tags: [],
    updatedAt: result.updatedAt,
    securityStatus: 'unknown',
    installState: 'installable',
  }
}

export function resetClawhubOwnerCacheForTests(): void {
  ownerCache.clear()
}

function checkedOwner(data: ClawhubDetail | ClawhubVersionDetail, expected?: string): string | undefined {
  const handles = [data.owner?.handle, data.skill?.owner?.handle, data.skill?.ownerHandle].filter(Boolean)
  const owner = expected || handles[0]
  if (handles.some(handle => typeof handle !== 'string' || !MARKET_OWNER_PATTERN.test(handle) || handle !== owner)) {
    throw new MarketUpstreamError('clawhub', MARKET_ERROR_CODES.upstreamBadResponse, 'clawhub returned a conflicting owner')
  }
  return owner
}

async function fetchSkill(slug: string) {
  const url = new URL(`/api/v1/skills/${encodeURIComponent(slug)}`, getProviderBase('clawhub'))
  const data = await clawhubFetchJson<ClawhubDetail>(url, slug)
  if (data.skill?.slug !== slug) {
    throw new MarketUpstreamError('clawhub', MARKET_ERROR_CODES.upstreamBadResponse, 'clawhub detail does not match the requested skill')
  }
  const request = requestedOwner.getStore()
  const owner = checkedOwner(data, request?.slug === slug ? request.owner : undefined)
  return { data, owner, version: releaseOf(data.skill, data.latestVersion?.version) }
}

async function fetchVersion(slug: string, version: string, owner?: string) {
  const url = new URL(`/api/v1/skills/${encodeURIComponent(slug)}/versions/${encodeURIComponent(version)}`, getProviderBase('clawhub'))
  const data = await withClawhubOwner(slug, owner, () => clawhubFetchJson<ClawhubVersionDetail>(url, slug))
  checkedOwner(data, owner)
  if ((data.skill?.slug && data.skill.slug !== slug) || (data.version?.version && data.version.version !== version)) {
    throw new MarketUpstreamError('clawhub', MARKET_ERROR_CODES.upstreamBadResponse, 'clawhub version does not match the requested release')
  }
  return data.version
}

export const clawhubProvider: MarketProvider = {
  source: 'clawhub',

  async list({ cursor, limit }): Promise<ProviderListPage> {
    const base = getProviderBase('clawhub')
    const url = new URL('/api/v1/skills', base)
    url.searchParams.set('limit', String(limit))
    url.searchParams.set('sort', 'downloads')
    if (cursor) url.searchParams.set('cursor', cursor)
    const data = await providerFetchJson<{ items?: ClawhubListItem[]; nextCursor?: string }>(
      'clawhub',
      url.toString(),
    )
    if (!Array.isArray(data.items)) {
      throw new MarketUpstreamError('clawhub', MARKET_ERROR_CODES.upstreamBadResponse, 'clawhub list missing items')
    }
    return {
      items: data.items.filter((i) => i?.slug).map(normalizeListItem),
      nextCursor: data.nextCursor || undefined,
    }
  },

  async search({ q, limit }): Promise<ProviderListPage> {
    const base = getProviderBase('clawhub')
    const url = new URL('/api/v1/search', base)
    url.searchParams.set('q', q)
    const data = await providerFetchJson<{ results?: ClawhubSearchResult[] }>('clawhub', url.toString())
    if (!Array.isArray(data.results)) {
      throw new MarketUpstreamError('clawhub', MARKET_ERROR_CODES.upstreamBadResponse, 'clawhub search missing results')
    }
    // Search also aggregates external registries, which cannot use ClawHub's
    // detail/file endpoints. Older native results omit source/install metadata.
    // Filter before capping so external results do not consume native slots.
    const nativeResults = data.results.filter((result) => result?.slug
      && (result.source === undefined || result.source === 'clawhub')
      && (result.install?.kind === undefined || result.install.kind === 'clawhub'))
    return { items: nativeResults.slice(0, limit).map(normalizeSearchResult) }
  },

  async detail(slug, options): Promise<NormalizedSkillDetail> {
    const { data, owner, version } = await fetchSkill(slug)
    // A pinned read may display its requested owner. Installation requires registry evidence.
    if (options?.requireOwner && !checkedOwner(data)) {
      throw new MarketUpstreamError('clawhub', MARKET_ERROR_CODES.upstreamBadResponse, 'clawhub detail missing owner')
    }
    let files: ProviderFileEntry[] = []
    let license: string | undefined = data.latestVersion?.license
    let security: { status: SecurityStatus; reports: SecurityReport[] } = { status: 'unknown', reports: [] }
    if (version) {
      try {
        const release = await fetchVersion(slug, version, owner)
        files = release?.files ?? []
        license = release?.license || license
        if (owner) security = mapSecurity(release?.security)
      } catch {
        // Version detail is best-effort; the skill detail is still useful without files.
      }
    }

    // ClawHub's description IS the SKILL.md content (frontmatter + body).
    const rawDescription = data.skill.description || ''
    let body = rawDescription
    let frontmatter: Record<string, unknown> | undefined
    if (rawDescription.startsWith('---')) {
      try {
        const parsed = parseFrontmatter(rawDescription)
        body = parsed.content
        frontmatter = parsed.frontmatter as Record<string, unknown>
      } catch {
        // Keep raw content when frontmatter parsing fails.
      }
    }

    const item = normalizeListItem(data.skill)
    const changelog = meaningfulChangelog(data.latestVersion?.changelog)
    const publishedAt = data.latestVersion?.createdAt
    return {
      ...item,
      version,
      ...(changelog
        ? { changelog: { version, text: changelog, publishedAt: typeof publishedAt === 'number' ? publishedAt : undefined } }
        : {}),
      ...(owner ? { pageUrl: `${CLAWHUB_SITE}/${encodeURIComponent(owner)}/${encodeURIComponent(item.slug)}` } : {}),
      author: {
        handle: owner || '',
        displayName: data.owner?.displayName,
        avatarUrl: data.owner?.image,
      },
      securityStatus: security.status,
      securityReports: security.reports.length ? security.reports : undefined,
      description: body,
      descriptionFrontmatter: frontmatter,
      license,
      files: files.map((f) => ({
        path: f.path,
        size: f.size,
        sha256: f.sha256,
        contentType: f.contentType,
        language: detectMarketLanguage(f.path),
        tooBig: false,
      })),
      totalSize: files.reduce((sum, f) => sum + (f.size || 0), 0),
    }
  },

  async listFiles(slug, version): Promise<ProviderFileEntry[]> {
    const target = version ? { version, owner: clawhubOwnerFor(slug) } : await fetchSkill(slug)
    if (!target.version) return []
    const release = await fetchVersion(slug, target.version, target.owner)
    return release?.files ?? []
  },

  async fetchFile(slug, filePath): Promise<{ content: string; size: number }> {
    const base = getProviderBase('clawhub')
    const url = new URL(`/api/v1/skills/${encodeURIComponent(slug)}/file`, base)
    url.searchParams.set('path', filePath)
    const res = await clawhubFetch(url, slug)
    if (!res.ok) {
      throw new MarketUpstreamError(
        'clawhub',
        res.status === 404 ? MARKET_ERROR_CODES.upstreamBadResponse : MARKET_ERROR_CODES.upstreamError,
        `clawhub file fetch failed (${res.status})`,
      )
    }
    return await readResponseTextWithLimit(
      'clawhub',
      res,
      MARKET_LIMITS.maxFileSize,
      `file ${filePath}`,
    )
  },
}
