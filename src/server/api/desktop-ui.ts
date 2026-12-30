/**
 * Desktop UI Preferences REST API
 *
 * GET  /api/desktop-ui/preferences          — read EchoFlow AgentMates UI preferences
 * PUT  /api/desktop-ui/preferences/expertise — update one preset or default at a known revision
 * PUT  /api/desktop-ui/preferences/sidebar  — persist sidebar project preferences
 * POST /api/desktop-ui/preferences/sidebar/pin — set one session's pin state
 * PUT  /api/desktop-ui/preferences/project-display-name — set or reset one project display name
 * GET  /api/desktop-ui/preferences/profile  — read profile identity and inline avatar
 * PUT  /api/desktop-ui/preferences/profile  — persist local profile preferences
 * GET  /api/desktop-ui/preferences/pet      — read only desktop pet preferences
 * PUT  /api/desktop-ui/preferences/pet      — patch desktop pet preferences
 * GET  /api/desktop-ui/preferences/profile/avatar — read local profile avatar
 * PUT  /api/desktop-ui/preferences/profile/avatar — persist local profile avatar
 * DELETE /api/desktop-ui/preferences/profile/avatar — reset local profile avatar
 */

import { ApiError, errorResponse } from '../middleware/errorHandler.js'
import { DesktopUiPreferencesService, type DesktopUiPreferences } from '../services/desktopUiPreferencesService.js'
import { isLocalExpertiseAuthorized, isPetAccessAuthorized } from '../localAccessAuth.js'
import type { ApiRequestContext } from '../remoteBrowserPolicy.js'

const desktopUiPreferencesService = new DesktopUiPreferencesService()
const noStore = { headers: { 'Cache-Control': 'no-store' } }

export async function handleDesktopUiApi(
  req: Request,
  url: URL,
  segments: string[],
  context: ApiRequestContext = {},
): Promise<Response> {
  const localExpertise = isLocalExpertiseAuthorized(req, context)
  function preferencesResponse(
    preferences: DesktopUiPreferences,
    result: { exists: boolean } | { ok: true } = { ok: true },
  ) {
    const visible = localExpertise ? preferences : { ...preferences, expertise: undefined }
    return Response.json({ ...result, preferences: visible }, noStore)
  }

  try {
    const sub = segments[2]
    const detail = segments[3]

    if (sub !== 'preferences') {
      throw ApiError.notFound(`Unknown desktop UI endpoint: ${sub}`)
    }

    if (detail === undefined) {
      if (req.method !== 'GET') throw methodNotAllowed(req.method)
      const { exists, preferences } = await desktopUiPreferencesService.readPreferences()
      return preferencesResponse(preferences, { exists })
    }

    if (detail === 'expertise' && segments.length === 4) {
      if (req.method !== 'PUT') throw methodNotAllowed(req.method)
      if (!localExpertise) throw new ApiError(403, 'Expertise preferences require local access', 'FORBIDDEN')
      const body = await parseJsonBody(req)
      const expertise = await desktopUiPreferencesService.updateExpertise(body?.change, body?.revision)
      return Response.json({ ok: true, expertise }, noStore)
    }

    if (detail === 'sidebar') {
      if (segments[4] === 'pin' && segments.length === 5) {
        if (req.method !== 'POST') throw methodNotAllowed(req.method)
        const pinnedSessions = await desktopUiPreferencesService.setSessionPinned(await parseJsonBody(req))
        return Response.json({ pinnedSessions })
      }
      if (segments.length !== 4) throw ApiError.notFound('Unknown sidebar preference')
      if (req.method !== 'PUT') throw methodNotAllowed(req.method)
      const body = await parseJsonBody(req)
      return preferencesResponse(await desktopUiPreferencesService.updateSidebarPreferences(body))
    }

    if (detail === 'project-directories') {
      if (req.method === 'GET') return Response.json(await desktopUiPreferencesService.getProjectDirectories(url.searchParams.get('workDir')))
      if (req.method !== 'PUT') throw methodNotAllowed(req.method)
      return Response.json({ ok: true, ...await desktopUiPreferencesService.updateProjectDirectories(await parseJsonBody(req)) })
    }

    if (detail === 'project-display-name') {
      if (req.method !== 'PUT') throw methodNotAllowed(req.method)
      const body = await parseJsonBody(req)
      const update = await desktopUiPreferencesService.updateProjectDisplayName(body)
      return Response.json({ ok: true, ...update })
    }

    if (detail === 'pet') {
      if (req.method === 'GET') {
        const result = await desktopUiPreferencesService.readPreferences()
        return Response.json({
          exists: result.exists,
          pet: result.preferences.pet,
        })
      }
      if (req.method !== 'PUT') throw methodNotAllowed(req.method)
      const body = await parseJsonBody(req)
      const preferences = await desktopUiPreferencesService.updatePetPreferences(body)
      if (isPetAccessAuthorized(req)) {
        return Response.json({ ok: true, pet: preferences.pet })
      }
      return preferencesResponse(preferences)
    }

    if (detail === 'profile') {
      const action = segments[4]

      if (action === undefined) {
        if (req.method === 'GET') {
          return Response.json({ profile: await desktopUiPreferencesService.readProfileSummary() }, noStore)
        }
        if (req.method !== 'PUT') throw methodNotAllowed(req.method)
        const body = await parseJsonBody(req)
        return preferencesResponse(await desktopUiPreferencesService.updateProfilePreferences(body))
      }

      if (action === 'avatar') {
        if (req.method === 'GET') {
          const avatar = await desktopUiPreferencesService.readProfileAvatar()
          if (!avatar) {
            throw ApiError.notFound('Profile avatar is not configured')
          }
          return new Response(new Uint8Array(avatar.bytes), {
            headers: {
              'Content-Type': avatar.contentType,
              'Cache-Control': 'no-store',
            },
          })
        }

        if (req.method === 'PUT') {
          const bytes = new Uint8Array(await req.arrayBuffer())
          return preferencesResponse(await desktopUiPreferencesService.updateProfileAvatar(
            bytes,
            req.headers.get('Content-Type'),
          ))
        }

        if (req.method === 'DELETE') {
          return preferencesResponse(await desktopUiPreferencesService.clearProfileAvatar())
        }

        throw methodNotAllowed(req.method)
      }

      throw ApiError.notFound(`Unknown desktop UI profile endpoint: ${action}`)
    }

    throw ApiError.notFound(`Unknown desktop UI preferences endpoint: ${detail}`)
  } catch (error) {
    return errorResponse(error)
  }
}

async function parseJsonBody(req: Request): Promise<Record<string, unknown>> {
  try {
    return (await req.json()) as Record<string, unknown>
  } catch {
    throw ApiError.badRequest('Invalid JSON body')
  }
}

function methodNotAllowed(method: string): ApiError {
  return new ApiError(405, `Method ${method} not allowed`, 'METHOD_NOT_ALLOWED')
}
