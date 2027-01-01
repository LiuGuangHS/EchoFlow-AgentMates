import { z } from 'zod'
import { resolveProviderSlotModelId } from '../../shared/providerModelSlots.js'
import { isLocalAccessAuthorized } from '../localAccessAuth.js'
import { ApiError } from '../middleware/errorHandler.js'
import { getEchoFlowConfigDir } from '../services/echoFlowConfigRoot.js'
import {
  assertSiHubGrantAtPublish, EchoFlowSiHubError, echoFlowSiHubOAuthService, sameSiHubGrant, siHubGrantChanged,
} from '../services/echoFlowSiHubOAuthService.js'
import { managedModelId } from '../services/providerRuntimeEnv.js'
import { assertProviderRevision, findSiHubProvider, ProviderService, selectionTarget, siHubSource } from '../services/providerService.js'
import { normalizeJsonObject } from '../services/recoverableJsonFile.js'
import { EchoFlowSiHubGrantIdSchema } from '../types/provider.js'
import { channelWriteTarget, commitChannel, hasSiteSessionBridgeToken, rateLimitResponse } from './echoflow.js'
import type { ApiRequestContext } from '../remoteBrowserPolicy.js'

const providers = new ProviderService()
const callbackSchema = z.strictObject({ callback: z.url().max(8192) })
const cancelSchema = z.strictObject({ state: z.string().min(1).max(1024) })
const bindingSchema = z.strictObject({
  subject: z.string().min(1),
  bindingId: z.string().min(1),
  grantId: EchoFlowSiHubGrantIdSchema.nullish(),
})
const modelsSchema = bindingSchema.extend({
  ...channelWriteTarget,
  model: z.string().min(1).optional(),
  sync: z.literal(true).optional(),
}).refine(input => !(input.model && input.sync))

function reply(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
}

function matchesGrant(input: z.infer<typeof bindingSchema>, saved: Awaited<ReturnType<typeof echoFlowSiHubOAuthService.requestBinding>>) {
  return saved && input.subject === saved.subject && input.bindingId === saved.bindingId &&
    (input.grantId === undefined || input.grantId === (saved.grantId ?? null))
}

async function localStatus() {
  const status = await echoFlowSiHubOAuthService.status()
  if (!status.loggedIn) return status
  // Older hosts have strict schemas and do not advertise the grant field.
  const account = { ...status, supportsProviderTarget: true, ...(!status.grantId && { supportsGrantId: true }) }
  const root = getEchoFlowConfigDir()
  const index = await providers.listProviders()
  const provider = findSiHubProvider(index, status)
  const source = siHubSource(provider)
  if (!provider || !source || !sameSiHubGrant(source, status)) {
    assertSiHubGrantAtPublish(status)
    return account
  }

  let selected = resolveProviderSlotModelId(provider, 'main')
  if (provider.id === index.activeId) {
    const snapshot = {}
    const settings = await providers.getManagedSettings(snapshot)
    const envModel = normalizeJsonObject(settings.env)?.ANTHROPIC_MODEL
    selected = managedModelId(settings) || (typeof envModel === 'string' && envModel.trim()) || selected
    await providers.assertActiveModelCurrent(selectionTarget(provider.id, provider), root, snapshot)
  }
  const models = echoFlowSiHubOAuthService.selectionModels(source, { verifyGrant: true })
  const availableModels = models.map(model => model.id)
  // Replacements may include new IDs that still need an explicit provider save.
  const requiresModelSelection = !availableModels.includes(selected) || !source.models.some(model => model.id === selected)
  return { ...account, requiresModelSelection, availableModels }
}

export async function handleEchoFlowSiHubOAuthApi(req: Request, segments: string[], context: ApiRequestContext = {}) {
  const action = segments[2]
  const service = echoFlowSiHubOAuthService
  try {
    if (context.remoteBrowser || (!context.localTrustedRequest && !isLocalAccessAuthorized(req))) {
      return reply({ error: 'desktop_only' }, 403)
    }
    if (!action && req.method === 'GET') return reply(await localStatus())
    if (!action && req.method === 'DELETE') {
      const target = await service.requestBinding()
      if (req.body) {
        const expected = bindingSchema.parse(await req.json().catch(() => null))
        if (!matchesGrant(expected, target)) throw siHubGrantChanged()
      }
      return reply(await service.logout(target, () => providers.revokeEchoFlowSiHubBindings()))
    }
    if (req.method !== 'POST' || segments.length !== 3) return reply({ error: 'not_found' }, 404)
    if (action === 'models') {
      const target = await service.requestBinding()
      const input = modelsSchema.parse(await req.json().catch(() => null))
      if (!target || !matchesGrant(input, target)) {
        if (input.grantId !== undefined) throw siHubGrantChanged()
        throw new EchoFlowSiHubError('invalid_grant')
      }
      const { subject, bindingId, model, sync } = input
      // Pin the target before the upstream catalog read. Only a selection
      // that started without a provider may restore a missing channel.
      const existing = model || sync ? findSiHubProvider(await providers.listProviders(), target) : undefined
      if (input.expectedRevision && !input.providerId) throw ApiError.badRequest('A revision requires a provider ID.')
      if (input.providerId !== undefined && input.providerId !== (existing?.id ?? null)) {
        throw ApiError.conflict('The provider changed. Reload before saving.')
      }
      assertProviderRevision(existing, input.expectedRevision)
      const models = await service.syncModels(subject, bindingId, req.signal, model || sync ? (source, signal) => commitChannel(async () => {
        signal.throwIfAborted()
        if (sync && !existing) throw new EchoFlowSiHubError('model_unavailable')
        if (model && !source.models.some(entry => entry.id === model)) throw new EchoFlowSiHubError('model_unavailable')
        await providers.configureEchoFlowSiHub(
          source, model, signal, sync ? 'sync' : 'select', existing?.id ?? null,
          () => assertSiHubGrantAtPublish(source), input.expectedRevision,
        )
      }) : undefined, target.grantId ?? null)
      return reply({ models })
    }
    const browserSessionAction = action === 'browser-start' || action === 'callback' || action === 'cancel'
    if (!hasSiteSessionBridgeToken(req) && !(context.localTrustedRequest && browserSessionAction)) {
      return reply({ error: 'desktop_bridge_required' }, 403)
    }
    if (action === 'start' || action === 'browser-start') return reply(await service.start(action === 'browser-start', req.signal))
    const body: unknown = await req.json().catch(() => null)
    if (action === 'cancel') {
      await service.cancel(cancelSchema.parse(body).state)
      return reply({ ok: true })
    }
    if (action === 'callback') {
      const result = await service.complete(callbackSchema.parse(body).callback, (source, main, signal) =>
        commitChannel(() => providers.configureEchoFlowSiHub(
          source, { initialModel: main }, signal, 'authorize', undefined,
          () => assertSiHubGrantAtPublish(source),
        )))
      if (result === 'syncFailed') return reply({ pending: true, syncFailed: true })
      return reply({ ok: true })
    }
    return reply({ error: 'not_found' }, 404)
  } catch (error) {
    if (error instanceof z.ZodError) return reply({ error: 'invalid_request' }, 400)
    if (error instanceof ApiError && error.statusCode >= 400 && error.statusCode < 500) {
      return reply({ error: error.code ?? 'invalid_request' }, error.statusCode)
    }
    if (error instanceof EchoFlowSiHubError && error.status === 429) return rateLimitResponse(error)
    const code = error instanceof EchoFlowSiHubError ? error.code : 'unavailable'
    if (code === 'model_unavailable' || code === 'no_models') return reply({ error: code }, 409)
    const status = ['unavailable', 'not_configured', 'handoff_not_configured', 'invalid_redirect_uri'].includes(code) ? 503 : 400
    return reply({ error: code }, status)
  }
}
