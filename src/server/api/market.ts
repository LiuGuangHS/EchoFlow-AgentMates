/**
 * Skills Market REST API
 *
 * GET  /api/market/skills                       — curated catalog (default) or live list/search
 *        ?scope=catalog|market&category=&q=&source=all|clawhub|skillhub&security=&installed=&cursor=&limit=
 *        `category` applies to the catalog scope only; an unknown key yields an empty page.
 * GET  /api/market/skills/{source}/{slug}       — full detail (description, files, security) ?owner=
 * GET  /api/market/skills/{source}/{slug}/file  — file content ?path=SKILL.md&owner=
 * POST /api/market/install                      — body {id: "source:slug", owner?, reviewId?, acknowledged?}
 *        `owner` pins a ClawHub slug (not unique across owners) to the copy the
 *        reader picked; it is ignored for SkillHub.
 * POST /api/market/uninstall                    — body {id, uninstallToken, owner? | local: true}
 *        ClawHub requires the installed owner. Use ?refresh=false for local removal without a registry read.
 * POST /api/market/uninstall-local              — body {dirName, instanceId} from /api/skills/detail
 * GET  /api/market/status                       — per-source health
 */

import { ApiError, errorResponse } from '../middleware/errorHandler.js'
import { installMarketSkill, uninstallLocalMarketSkill, uninstallMarketSkill, type InstallReview } from '../services/market/installService.js'
import { recoverMarketRemovals, verifyMarketInstallation } from '../services/market/installationIdentity.js'
import {
  getMarketFileContent,
  getMarketSkillDetail,
  getMarketStatus,
  isValidMarketFilePath,
  listMarketSkills,
} from '../services/market/marketService.js'
import {
  MARKET_ERROR_CODES,
  MARKET_OWNER_PATTERN,
  MARKET_SCOPES,
  MARKET_SOURCES,
  MarketUpstreamError,
  parseSkillId,
  sanitizeDirName,
  type MarketScope,
  type MarketSource,
} from '../services/market/types.js'

const VALID_SECURITY = new Set(['all', 'verified', 'benign', 'unknown', 'flagged'])
const VALID_INSTALLED = new Set(['all', 'installed', 'installable'])

function parseSource(raw: string | null): 'all' | MarketSource {
  if (!raw || raw === 'all') return 'all'
  if (MARKET_SOURCES.includes(raw as MarketSource)) return raw as MarketSource
  throw ApiError.badRequest(`Invalid source: ${raw}`)
}

function parseScope(raw: string | null): MarketScope {
  if (!raw) return 'catalog'
  if (MARKET_SCOPES.includes(raw as MarketScope)) return raw as MarketScope
  throw ApiError.badRequest(`Invalid scope: ${raw}`)
}

function parsePathSource(raw: string | undefined): MarketSource {
  if (raw && MARKET_SOURCES.includes(raw as MarketSource)) return raw as MarketSource
  throw ApiError.badRequest(`Invalid market source: ${raw ?? ''}`)
}

function parseSlug(raw: string | undefined): string {
  if (!raw) throw ApiError.badRequest('Missing skill slug')
  const slug = decodeURIComponent(raw)
  if (slug.includes('/') || slug.includes('\\') || slug.includes('..')) {
    throw ApiError.badRequest(`Invalid skill slug: ${slug}`)
  }
  return slug
}

function parseOwner(raw: unknown, source: MarketSource): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string' || !MARKET_OWNER_PATTERN.test(raw)) {
    throw ApiError.badRequest(`Invalid owner: ${String(raw)}`)
  }
  return source === 'clawhub' ? raw : undefined
}

async function parseJsonBody(req: Request): Promise<Record<string, unknown>> {
  req.signal.throwIfAborted()
  try {
    const body = (await req.json()) as Record<string, unknown>
    req.signal.throwIfAborted()
    if (typeof body !== 'object' || body === null) throw new Error('not an object')
    return body
  } catch {
    req.signal.throwIfAborted()
    throw ApiError.badRequest('Invalid JSON body')
  }
}

function parseIdFromBody(body: Record<string, unknown>): { source: MarketSource; slug: string } {
  const id = typeof body.id === 'string' ? body.id : ''
  const parsed = parseSkillId(id)
  if (!parsed) throw ApiError.badRequest(`Invalid skill id: ${id || '(missing)'}`)
  return parsed
}

function parseInstallReview({ reviewId, acknowledged }: Record<string, unknown>): InstallReview {
  if (acknowledged !== undefined && typeof acknowledged !== 'boolean') {
    throw ApiError.badRequest('Invalid market acknowledgement')
  }
  const review: InstallReview = { acknowledged: acknowledged === true }
  if (reviewId !== undefined) {
    if (typeof reviewId !== 'string' || !/^[a-f0-9]{64}$/.test(reviewId)) {
      throw ApiError.badRequest('Invalid market review id')
    }
    review.reviewId = reviewId
  }
  return review
}

export async function handleMarketApi(
  req: Request,
  url: URL,
  segments: string[],
): Promise<Response> {
  try {
    const method = req.method
    const sub = segments[2]

    if (method === 'GET' && sub === 'skills' && !segments[3]) {
      const limitRaw = Number.parseInt(url.searchParams.get('limit') || '24', 10)
      const limit = Math.min(100, Math.max(1, Number.isNaN(limitRaw) ? 24 : limitRaw))
      const security = url.searchParams.get('security') || 'all'
      const installed = url.searchParams.get('installed') || 'all'
      if (!VALID_SECURITY.has(security)) throw ApiError.badRequest(`Invalid security filter: ${security}`)
      if (!VALID_INSTALLED.has(installed)) throw ApiError.badRequest(`Invalid installed filter: ${installed}`)
      const scope = parseScope(url.searchParams.get('scope'))
      const category = url.searchParams.get('category')?.trim()

      await recoverMarketRemovals()
      const result = await listMarketSkills({
        q: url.searchParams.get('q')?.trim() || undefined,
        scope,
        category: category && category !== 'all' ? category : undefined,
        source: parseSource(url.searchParams.get('source')),
        security,
        installed: installed as 'all' | 'installed' | 'installable',
        cursor: url.searchParams.get('cursor') || undefined,
        limit,
      })
      const items = await Promise.all(result.items.map(item => verifyMarketInstallation(item)))
      return Response.json({
        ...result,
        items: installed === 'installed' ? items.filter(item => item.installState === 'installed') : items,
      })
    }

    if (method === 'GET' && sub === 'skills' && segments[3] && segments[4] && !segments[5]) {
      const source = parsePathSource(segments[3])
      const slug = parseSlug(segments[4])
      const owner = parseOwner(url.searchParams.get('owner'), source)
      const dirName = sanitizeDirName(slug)
      if (dirName) await recoverMarketRemovals(dirName)
      const { skill, sourceStatus } = await getMarketSkillDetail(source, slug, { owner })
      if (skill.slug !== slug || skill.source !== source || (owner && skill.author.handle && skill.author.handle !== owner)) {
        throw new ApiError(502, 'Market returned a different skill', MARKET_ERROR_CODES.upstreamBadResponse)
      }
      const resolved = owner && !skill.author.handle ? { ...skill, author: { ...skill.author, handle: owner } } : skill
      return Response.json({ skill: await verifyMarketInstallation(resolved, true), sourceStatus })
    }

    if (method === 'GET' && sub === 'skills' && segments[3] && segments[4] && segments[5] === 'file') {
      const source = parsePathSource(segments[3])
      const slug = parseSlug(segments[4])
      const filePath = url.searchParams.get('path') || ''
      if (!isValidMarketFilePath(filePath)) {
        throw ApiError.badRequest(`Invalid file path: ${filePath}`)
      }
      const owner = parseOwner(url.searchParams.get('owner'), source)
      const file = await getMarketFileContent(source, slug, filePath, owner)
      return Response.json({ file })
    }

    if (method === 'GET' && sub === 'status') {
      return Response.json({ sources: getMarketStatus() })
    }

    if (method === 'POST' && sub === 'install') {
      const body = await parseJsonBody(req)
      const { source, slug } = parseIdFromBody(body)
      const owner = parseOwner(body.owner, source)
      const result = await installMarketSkill(source, slug, owner, req.signal, parseInstallReview(body))
      return Response.json({ ok: true, installedPath: result.installedPath, skill: result.skill })
    }

    // Older hosts ignore extra fields on /uninstall. Use a distinct route and omit the market id entirely.
    if (method === 'POST' && sub === 'uninstall-local' && segments.length === 3) {
      const body = await parseJsonBody(req)
      if (Object.keys(body).length !== 2 || typeof body.dirName !== 'string' || typeof body.instanceId !== 'string') {
        throw ApiError.badRequest('Expected a local installation confirmation')
      }
      const removedPath = await uninstallLocalMarketSkill(body.dirName, body.instanceId, req.signal)
      return Response.json({ ok: true, removedPath })
    }

    if (method === 'POST' && sub === 'uninstall') {
      const body = await parseJsonBody(req)
      if ('instanceId' in body || 'dirName' in body) {
        throw ApiError.badRequest('Local installation confirmations require /api/market/uninstall-local')
      }
      const { source, slug } = parseIdFromBody(body)
      const result = await uninstallMarketSkill(source, slug, {
        owner: parseOwner(body.owner, source),
        local: body.local === true,
        uninstallToken: typeof body.uninstallToken === 'string' ? body.uninstallToken : undefined,
      }, url.searchParams.get('refresh') !== 'false', req.signal)
      return Response.json({ ok: true, removedPath: result.removedPath, skill: result.skill })
    }

    throw new ApiError(
      405,
      `Method ${method} not allowed on /api/market${sub ? `/${sub}` : ''}`,
      'METHOD_NOT_ALLOWED',
    )
  } catch (error) {
    if (req.signal.aborted && error === req.signal.reason) return new Response(null, { status: 499 })
    if (error instanceof MarketUpstreamError) {
      const status = error.code === MARKET_ERROR_CODES.upstreamBadResponse ? 404 : 502
      return errorResponse(new ApiError(status, error.message, error.code))
    }
    return errorResponse(error)
  }
}
