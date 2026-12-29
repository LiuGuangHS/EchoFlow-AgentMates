/**
 * SkillHub provider (https://api.skillhub.cn)
 *
 * Endpoints (verified against the live API):
 *  - GET /api/skills?page=&pageSize=&keyword=      → {code, data:{skills[], total}, message}
 *      NOTE: pagination param MUST be `pageSize` (a `limit` param is silently ignored)
 *      NOTE: search param MUST be `keyword` (a `q` param is silently ignored)
 *  - GET /api/v1/skills/{slug}                     → {skill, owner, latestVersion, securityReports}
 *  - GET /api/v1/skills/{slug}/files               → {count, files:[{path, sha256, size}]}
 *  - GET /api/v1/skills/{slug}/file?path=          → 302 redirect to Tencent COS (follow)
 */

import { skillhubVerdict } from './catalog/catalogSnapshot.js'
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
  sanitizeDirName,
  skillId,
  type MarketProvider,
  type NormalizedSkill,
  type NormalizedSkillDetail,
  type ProviderFileEntry,
  type ProviderListPage,
  type SecurityReport,
  type SecurityStatus,
} from './types.js'

type SkillhubListItem = {
  slug: string
  name?: string
  /** Detail endpoint uses displayName/summary/summary_zh instead of name/description/description_zh */
  displayName?: string
  summary?: string
  summary_zh?: string
  description?: string
  description_zh?: string
  category?: string
  subCategories?: Array<{ key?: string; name?: string }>
  downloads?: number
  installs?: number
  stars?: number
  iconUrl?: string
  ownerName?: string
  labels?: Record<string, string>
  source?: string
  upstream_url?: string
  verified?: boolean
  securityReports?: SkillhubSecurityReports
  version?: string
  updated_at?: number
}

type SkillhubEnvelope<T> = { code: number; data: T; message?: string }

type SkillhubSecurityReports = Record<
  string,
  { status?: string; statusText?: string; reportUrl?: string } | undefined
>

type SkillhubDetail = {
  skill?: SkillhubListItem & { stats?: { downloads?: number; installs?: number; stars?: number } }
  owner?: { handle?: string; displayName?: string; image?: string }
  latestVersion?: { version?: string; changelog?: string; createdAt?: number }
  securityReports?: SkillhubSecurityReports
}

function mapSecurity(
  reports: SkillhubSecurityReports | undefined,
  verified: boolean | undefined,
): { status: SecurityStatus; reports: SecurityReport[] } {
  const normalized: SecurityReport[] = []
  for (const [vendor, report] of Object.entries(reports ?? {})) {
    if (typeof report?.status !== 'string' || !report.status) continue
    normalized.push({
      vendor,
      status: report.status,
      statusText: report.statusText || report.status,
      reportUrl: report.reportUrl,
    })
  }
  // Publisher verification alone says nothing about the files in this release.
  const { verdict } = skillhubVerdict({ securityReports: reports, skill: { verified: verified === true } })
  if (verdict === 'malicious' || verdict === 'suspicious') return { status: 'flagged', reports: normalized }
  return { status: verdict === 'clean' ? 'benign' : verdict, reports: normalized }
}

function parseUpstream(item: SkillhubListItem): NormalizedSkill['upstream'] {
  if (item.source !== 'clawhub' || typeof item.upstream_url !== 'string') return undefined
  try {
    const url = new URL(item.upstream_url)
    // Only the canonical public path identifies a mirror. Reject credentials,
    // query overrides and dot segments that URL would otherwise normalize away.
    if (url.origin !== 'https://clawhub.ai' || item.upstream_url !== url.origin + url.pathname) return undefined
    const match = /^\/([^/]+)\/([^/]+)\/?$/.exec(url.pathname)
    const owner = match?.[1]
    const slug = match?.[2]
    if (!owner || !MARKET_OWNER_PATTERN.test(owner) || !slug || !sanitizeDirName(slug)) return undefined
    return { source: 'clawhub', slug, owner }
  } catch {
    return undefined
  }
}

function normalizeListItem(item: SkillhubListItem): NormalizedSkill {
  const security = mapSecurity(item.securityReports, item.verified)
  const tags: string[] = []
  for (const sub of item.subCategories ?? []) {
    if (sub?.name) tags.push(sub.name)
  }
  return {
    id: skillId('skillhub', item.slug),
    source: 'skillhub',
    slug: item.slug,
    name: item.name || item.displayName || item.slug,
    summary: item.description_zh || item.description || item.summary_zh || item.summary || '',
    author: { handle: item.ownerName || '' },
    stats: {
      downloads: item.downloads ?? 0,
      installs: item.installs,
      stars: item.stars,
    },
    tags,
    category: item.category,
    version: item.version,
    updatedAt: item.updated_at,
    iconUrl: item.iconUrl || undefined,
    securityStatus: security.status,
    securityReports: security.reports.length ? security.reports : undefined,
    requiresApiKey: item.labels?.requires_api_key === 'true',
    verified: typeof item.verified === 'boolean' ? item.verified : undefined,
    upstream: parseUpstream(item),
    installState: 'installable',
  }
}

async function fetchPage(params: { keyword?: string; page: number; pageSize: number }): Promise<ProviderListPage> {
  const base = getProviderBase('skillhub')
  const url = new URL('/api/skills', base)
  url.searchParams.set('page', String(params.page))
  url.searchParams.set('pageSize', String(params.pageSize))
  if (params.keyword) url.searchParams.set('keyword', params.keyword)

  const envelope = await providerFetchJson<SkillhubEnvelope<{ skills?: SkillhubListItem[]; total?: number }>>(
    'skillhub',
    url.toString(),
  )
  if (envelope.code !== 0 || !Array.isArray(envelope.data?.skills)) {
    throw new MarketUpstreamError(
      'skillhub',
      MARKET_ERROR_CODES.upstreamBadResponse,
      `skillhub responded code=${envelope.code}: ${envelope.message || 'bad payload'}`,
    )
  }
  const items = envelope.data.skills.filter((s) => s?.slug).map(normalizeListItem)
  const total = envelope.data.total ?? 0
  const hasMore = params.page * params.pageSize < total
  return {
    items,
    nextCursor: hasMore ? String(params.page + 1) : undefined,
    total,
  }
}

export const skillhubProvider: MarketProvider = {
  source: 'skillhub',

  async list({ cursor, limit }): Promise<ProviderListPage> {
    const page = cursor ? Math.max(1, Number.parseInt(cursor, 10) || 1) : 1
    return fetchPage({ page, pageSize: limit })
  },

  async search({ q, cursor, limit }): Promise<ProviderListPage> {
    const page = cursor ? Math.max(1, Number.parseInt(cursor, 10) || 1) : 1
    return fetchPage({ keyword: q, page, pageSize: limit })
  },

  async detail(slug): Promise<NormalizedSkillDetail> {
    const base = getProviderBase('skillhub')
    const data = await providerFetchJson<SkillhubDetail>(
      'skillhub',
      new URL(`/api/v1/skills/${encodeURIComponent(slug)}`, base).toString(),
    )
    if (data.skill?.slug !== slug) {
      throw new MarketUpstreamError('skillhub', MARKET_ERROR_CODES.upstreamBadResponse, 'skillhub detail does not match the requested skill')
    }

    const item = normalizeListItem({ ...data.skill, securityReports: data.securityReports ?? data.skill.securityReports })
    if ((data.owner?.handle && item.author.handle && data.owner.handle !== item.author.handle) ||
        (data.latestVersion?.version && item.version && data.latestVersion.version !== item.version)) {
      throw new MarketUpstreamError('skillhub', MARKET_ERROR_CODES.upstreamBadResponse, 'skillhub returned a conflicting release')
    }
    if (data.skill.stats) {
      item.stats = {
        downloads: data.skill.stats.downloads ?? item.stats.downloads,
        installs: data.skill.stats.installs ?? item.stats.installs,
        stars: data.skill.stats.stars ?? item.stats.stars,
      }
    }
    const version = data.latestVersion?.version || item.version
    const changelog = meaningfulChangelog(data.latestVersion?.changelog)
    const publishedAt = data.latestVersion?.createdAt

    let files: ProviderFileEntry[] = []
    try {
      files = await skillhubProvider.listFiles(slug, version)
    } catch {
      // File list is best-effort at detail time; install re-fetches it.
    }

    // SkillHub detail has no full SKILL.md body — fetch it for the overview tab.
    let description = ''
    const skillMd = files.find((f) => f.path === 'SKILL.md')
    if (skillMd) {
      try {
        const fetched = await skillhubProvider.fetchFile(slug, 'SKILL.md')
        description = fetched.content
      } catch {
        description = item.summary
      }
    } else {
      description = item.summary
    }

    return {
      ...item,
      version,
      ...(changelog
        ? { changelog: { version, text: changelog, publishedAt: typeof publishedAt === 'number' ? publishedAt : undefined } }
        : {}),
      author: {
        handle: data.owner?.handle || item.author.handle,
        displayName: data.owner?.displayName,
        avatarUrl: data.owner?.image || undefined,
      },
      description,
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
    const base = getProviderBase('skillhub')
    const data = await providerFetchJson<{ version?: string; files?: ProviderFileEntry[] }>(
      'skillhub',
      new URL(`/api/v1/skills/${encodeURIComponent(slug)}/files`, base).toString(),
    )
    if (version && data.version && data.version !== version) {
      throw new MarketUpstreamError('skillhub', MARKET_ERROR_CODES.upstreamBadResponse, 'skillhub files belong to another release')
    }
    if (!Array.isArray(data.files)) {
      throw new MarketUpstreamError('skillhub', MARKET_ERROR_CODES.upstreamBadResponse, 'skillhub files missing list')
    }
    return data.files
  },

  async fetchFile(slug, filePath): Promise<{ content: string; size: number }> {
    const base = getProviderBase('skillhub')
    const url = new URL(`/api/v1/skills/${encodeURIComponent(slug)}/file`, base)
    url.searchParams.set('path', filePath)
    // 302 → Tencent COS; providerFetch follows redirects.
    const res = await providerFetch('skillhub', url.toString())
    if (!res.ok) {
      throw new MarketUpstreamError(
        'skillhub',
        res.status === 404 ? MARKET_ERROR_CODES.upstreamBadResponse : MARKET_ERROR_CODES.upstreamError,
        `skillhub file fetch failed (${res.status})`,
      )
    }
    return await readResponseTextWithLimit(
      'skillhub',
      res,
      MARKET_LIMITS.maxFileSize,
      `file ${filePath}`,
    )
  },
}
