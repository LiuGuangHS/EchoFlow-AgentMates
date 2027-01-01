/**
 * Providers REST API
 *
 * GET    /api/providers                  — list all saved providers + activeId + providerOrder
 * GET    /api/providers/presets           — list available presets
 * GET    /api/providers/auth-status       — check whether any usable auth exists
 *                                           (?providerId=<id>: only that provider's own auth)
 * GET    /api/providers/settings          — read AgentMates managed settings.json
 * GET    /api/providers/cc-switch/scan    — scan a local cc-switch install
 * GET    /api/providers/magpie            — the local Magpie gateway's state and catalog
 * POST   /api/providers/magpie/open       — open the Magpie app (macOS)
 * POST   /api/providers                  — add a provider
 * POST   /api/providers/cc-switch/import  — import scanned cc-switch providers
 * POST   /api/providers/models            — list upstream models for a config
 * PUT    /api/providers/settings          — update AgentMates managed settings.json
 * POST   /api/providers/settings          — commit a provider and explicit desktop JSON edits together
 * PUT    /api/providers/:id              — update a provider
 * DELETE /api/providers/:id              — delete a provider
 * POST   /api/providers/:id/activate     — activate a saved provider
 * GET    /api/providers/:id/quota        — current Grok allowance or DeepSeek wallet
 * GET    /api/providers/:id/models       — read built-in OAuth model mapping
 * PUT    /api/providers/:id/models       — update built-in OAuth model mapping
 * POST   /api/providers/official         — activate official (clear env)
 * POST   /api/providers/:id/test         — test a saved provider
 * POST   /api/providers/test             — test unsaved config
 */

import { z } from 'zod'
import { baseProviderModelId } from '../../shared/providerModelSlots.js'
import { assertProviderRevision, parseExpectedRevision, ProviderService, providerEditRevision } from '../services/providerService.js'
import { expectedSiHubGrantId } from '../services/echoFlowSiHubOAuthService.js'
import { openMagpieApp } from '../services/magpieGateway.js'
import { PROVIDER_PRESETS } from '../config/providerPresets.js'
import {
  ApiFormatSchema,
  CreateProviderSchema,
  hasProbeCredential,
  ProviderAuthStrategySchema,
  DEEPSEEK_ACCOUNT_PROVIDER_ID,
  ModelMappingSchema,
  ProviderEditRevisionSchema,
  ProviderProxyConfigSchema,
  ProviderSettingsChangeSchema,
  UpdateProviderSchema,
  TestProviderSchema,
  ReorderProvidersSchema,
  type EchoFlowSiHubSource,
  type SavedProvider,
} from '../types/provider.js'
import { ApiError, errorResponse } from '../middleware/errorHandler.js'
import { diagnosticsService } from '../services/diagnosticsService.js'
import {
  readCcSwitchProviders,
  resolveCcSwitchImports,
  toCcSwitchScanResult,
} from '../services/ccSwitchImport.js'
import { fetchProviderModels } from '../services/providerModelCatalog.js'
import { ECHOFLOW_BASE_URLS } from '../services/echoflowApiService.js'
import { applyMainStationPricingFilter } from '../services/mainStationExtensions/pricing.js'
import { applyMissingCapabilityLimits, fetchMainStationCapabilityMap } from '../services/mainStationExtensions/capabilities.js'
import { MainStationContentClient } from '../services/mainStationContent/contentClient.js'
import { getProviderQuota } from '../services/providerQuota.js'

const providerService = new ProviderService()

const CreateRequestSchema = CreateProviderSchema.extend({
  credentialSource: z.never().optional(),
  activateOnSave: z.boolean().optional(),
})

const UpdateRequestSchema = UpdateProviderSchema.extend({
  activateOnSave: z.boolean().optional(),
  expectedRevision: ProviderEditRevisionSchema.optional(),
}).transform(({ credentialSource, ...input }) => ({
  ...input,
  // An old editor can echo a binding. Only the account API can supply one.
  ...(credentialSource !== undefined && { expectedCredentialSource: credentialSource }),
}))

const ProviderEditorSchema = z.object({
  id: z.string().min(1).optional(),
  input: z.unknown(),
  changes: z.array(ProviderSettingsChangeSchema).min(1),
}).strict()

function editorRecord(provider: SavedProvider) {
  return { ...provider, editRevision: providerEditRevision(provider) }
}

const CcSwitchImportSchema = z.object({
  sourceIds: z.array(z.string().min(1)).min(1),
})

const FetchProviderModelsSchema = z.object({
  baseUrl: z.string().min(1),
  apiKey: z.string(),
  apiFormat: ApiFormatSchema.optional(),
  authStrategy: ProviderAuthStrategySchema.optional(),
  presetId: z.string().optional(),
  raw: z.boolean().optional(),
  isFullUrl: z.boolean().optional(),
  proxy: ProviderProxyConfigSchema.optional(),
  // `modelsUrl` is deliberately NOT accepted over HTTP. The service still
  // supports the override for internal callers, but exposing a free-form
  // endpoint on an authenticated route only widens the request surface — no
  // client sends it.
}).refine(hasProbeCredential, { path: ['apiKey'], message: 'API key is required for this protocol' })

const OfficialProviderModelsUpdateSchema = z.object({
  models: ModelMappingSchema.extend({
    main: z.string().trim().min(1),
  }),
})

// Legacy modelId is session-only. Only selectModelId changes the global picker.
async function readActivationSelection(req: Request, source?: EchoFlowSiHubSource) {
  const body: Record<string, unknown> = req.body ? await parseJsonBody(req) : {}
  const { selectModelId, expectedGrantId } = body
  if (selectModelId !== undefined && (typeof selectModelId !== 'string' || !baseProviderModelId(selectModelId))) {
    throw ApiError.badRequest('Invalid selected model')
  }
  return {
    selectModelId,
    expectedRevision: parseExpectedRevision(body.expectedRevision),
    grantId: expectedSiHubGrantId(expectedGrantId, source),
  }
}

export async function handleProvidersApi(
  req: Request,
  url: URL,
  segments: string[],
  writer: ProviderService = providerService,
): Promise<Response> {
  try {
    const id = segments[2]
    const action = segments[3]

    // POST /api/providers/test
    if (id === 'test' && req.method === 'POST') {
      return await handleTestUnsaved(req)
    }

    // POST /api/providers/models
    if (id === 'models' && req.method === 'POST') {
      return await handleFetchModels(req)
    }

    // /api/providers/cc-switch/* — registered before the generic :id handlers
    if (id === 'cc-switch') {
      if (action === 'scan') {
        if (req.method !== 'GET') throw methodNotAllowed(req.method)
        return await handleCcSwitchScan()
      }
      if (action === 'import') {
        if (req.method !== 'POST') throw methodNotAllowed(req.method)
        return await handleCcSwitchImport(req, writer)
      }
      throw ApiError.notFound(`Unknown cc-switch route: ${action ?? ''}`)
    }

    // /api/providers/magpie — the local gateway, ahead of the generic :id handlers
    if (id === 'magpie') {
      if (!action) {
        if (req.method !== 'GET') throw methodNotAllowed(req.method)
        return Response.json(await providerService.getMagpieState({
          force: url.searchParams.get('refresh') === '1',
          providerId: url.searchParams.get('providerId') || undefined,
        }))
      }
      if (action === 'open') {
        if (req.method !== 'POST') throw methodNotAllowed(req.method)
        return Response.json(await openMagpieApp())
      }
      throw ApiError.notFound(`Unknown Magpie route: ${action}`)
    }

    // GET /api/providers/presets
    // Carries retired presets too (flagged `deprecated`), so a consumer resolving a saved
    // provider's presetId still finds it. Filter on `deprecated` to build add-provider choices.
    if (id === 'presets' && req.method === 'GET') {
      return Response.json({ presets: PROVIDER_PRESETS })
    }

    // GET /api/providers/auth-status[?providerId=<id>]
    if (id === 'auth-status' && req.method === 'GET') {
      const status = await providerService.checkAuthStatus(readAuthStatusProviderId(url))
      return Response.json(status)
    }

    // /api/providers/settings
    if (id === 'settings') {
      if (req.method === 'POST' && segments.length === 3) return await handleEditorSave(req, writer)
      if (req.method === 'GET') {
        return Response.json(await providerService.getManagedSettings())
      }
      if (req.method === 'PUT') {
        const body = await parseJsonBody(req)
        await writer.applyManagedSettingsEdit(body)
        return Response.json({ ok: true })
      }
      throw methodNotAllowed(req.method)
    }

    // POST /api/providers/official
    if (id === 'official' && req.method === 'POST') {
      const { selectModelId: selected, expectedRevision } = await readActivationSelection(req)
      assertProviderRevision(undefined, expectedRevision)
      const committedModelId = selected === undefined
        ? await writer.activateOfficial(req.signal)
        : await writer.activateOfficial(req.signal, selected)
      return Response.json({ ok: true, modelSelectionCommitted: true, committedModelId })
    }

    // PUT /api/providers/reorder
    if (id === 'reorder') {
      if (req.method !== 'PUT') throw methodNotAllowed(req.method)
      return await handleReorder(req, writer)
    }

    // /api/providers (no ID)
    if (!id) {
      if (req.method === 'GET') {
        const { providers, activeId, providerOrder } = await providerService.listProviders()
        // The built-in DeepSeek account is not a saved provider, but the model
        // picker shows its alias rows like one, from the mapping the user saved.
        const deepSeekAccountModels =
          await providerService.getOfficialProviderModels(DEEPSEEK_ACCOUNT_PROVIDER_ID)
        return Response.json({
          providers: providers.map(editorRecord), activeId, providerOrder, deepSeekAccountModels,
          selectModelOnActivation: true,
        }, { headers: { 'Cache-Control': 'no-store' } })
      }
      if (req.method === 'POST') {
        return await handleCreate(req, writer)
      }
      throw methodNotAllowed(req.method)
    }

    // /api/providers/:id/activate
    if (action === 'activate') {
      if (req.method !== 'POST') throw methodNotAllowed(req.method)
      const target = await writer.readSelectionTarget(id)
      const { selectModelId, grantId, expectedRevision = target.editRevision } = await readActivationSelection(req, target.source)
      const committedModelId = grantId !== undefined || expectedRevision !== undefined
        ? await writer.activateProvider(id, req.signal, selectModelId, grantId, expectedRevision)
        : selectModelId === undefined
          ? await writer.activateProvider(id, req.signal)
          : await writer.activateProvider(id, req.signal, selectModelId)
      return Response.json({ ok: true, modelSelectionCommitted: true, committedModelId })
    }

    if (action === 'quota') {
      if (req.method !== 'GET') throw methodNotAllowed(req.method)
      if (segments.length !== 4 || (id !== 'grok-official' && id !== 'deepseek-account')) {
        throw ApiError.notFound('Unknown provider quota')
      }
      return Response.json(await getProviderQuota(id, url.searchParams.get('refresh') === '1'), {
        headers: { 'Cache-Control': 'no-store' },
      })
    }

    // /api/providers/:id/models — built-in OAuth provider model aliases
    if (action === 'models') {
      if (req.method === 'GET') {
        const models = await providerService.getOfficialProviderModels(id)
        return Response.json({ models })
      }
      if (req.method === 'PUT') {
        const parsed = OfficialProviderModelsUpdateSchema.safeParse(await parseJsonBody(req))
        if (!parsed.success) {
          throw ApiError.badRequest(parsed.error.issues.map((issue) => issue.message).join('; '))
        }
        const models = await writer.updateOfficialProviderModels(id, parsed.data.models, req.signal)
        return Response.json({ models })
      }
      throw methodNotAllowed(req.method)
    }

    // /api/providers/:id/test
    if (action === 'test') {
      if (req.method !== 'POST') throw methodNotAllowed(req.method)
      let body: unknown
      try {
        body = await req.json()
      } catch { /* no body is fine — uses saved values */ }
      let overrides: { modelId?: string } | undefined
      if (body && typeof body === 'object') {
        const candidate = body as Record<string, unknown>
        for (const field of ['baseUrl', 'apiFormat', 'authStrategy']) {
          if (Object.prototype.hasOwnProperty.call(candidate, field)) {
            throw ApiError.badRequest(
              `${field} cannot be overridden when testing with a saved provider key`,
            )
          }
        }
        if (candidate.modelId !== undefined && typeof candidate.modelId !== 'string') {
          throw ApiError.badRequest('modelId must be a string')
        }
        overrides = candidate.modelId === undefined
          ? undefined
          : { modelId: candidate.modelId as string }
      }
      const result = await providerService.testProvider(id, overrides)
      if (!result.connectivity.success || result.proxy?.success === false) {
        void diagnosticsService.recordEvent({
          type: 'provider_test_failed',
          severity: 'warn',
          summary: result.connectivity.error || result.proxy?.error || 'Provider test failed',
          details: {
            providerId: id,
            httpStatus: result.connectivity.httpStatus ?? result.proxy?.httpStatus,
            modelId: overrides?.modelId,
            connectivity: result.connectivity,
            proxy: result.proxy,
          },
        })
      }
      return Response.json({ result })
    }

    // /api/providers/:id
    if (req.method === 'GET') {
      const provider = await providerService.getProvider(id)
      if (provider.credentialSource?.kind === 'echoflowsihub-app-oauth') {
        const { grantId: _grantId, ...credentialSource } = provider.credentialSource
        return Response.json({ provider: { ...provider, credentialSource } })
      }
      return Response.json({ provider })
    }
    if (req.method === 'PUT') {
      return await handleUpdate(req, id, writer)
    }
    if (req.method === 'DELETE') {
      await writer.deleteProvider(id, req.signal)
      return Response.json({ ok: true })
    }

    throw methodNotAllowed(req.method)
  } catch (error) {
    return errorResponse(error)
  }
}

// Older hosts reject POST on this desktop-only route before writing either file.
async function handleEditorSave(req: Request, writer: ProviderService): Promise<Response> {
  const body = ProviderEditorSchema.safeParse(await parseJsonBody(req))
  if (!body.success) throw ApiError.badRequest('Invalid provider settings edit')
  const { id, input, changes } = body.data
  if (id !== undefined) {
    const parsed = UpdateRequestSchema.safeParse(input)
    if (!parsed.success) throw ApiError.badRequest('Invalid provider update')
    const receipt = await writer.updateProviderWithReceipt(id, parsed.data, req.signal, changes)
    return Response.json({ ...receipt, modelSelectionCommitted: true })
  }
  const parsed = CreateRequestSchema.safeParse(input)
  if (!parsed.success) throw ApiError.badRequest('Invalid provider')
  if (parsed.data.activateOnSave) {
    const receipt = await writer.addProviderWithReceipt(parsed.data, req.signal, changes)
    return Response.json({ ...receipt, modelSelectionCommitted: true }, { status: 201 })
  }
  const provider = await writer.addProvider(parsed.data, req.signal, changes)
  return Response.json({ provider }, { status: 201 })
}

async function handleCreate(req: Request, writer: ProviderService): Promise<Response> {
  const body = await parseJsonBody(req)
  try {
    const input = CreateRequestSchema.parse(body)
    if (input.activateOnSave) {
      const receipt = await writer.addProviderWithReceipt(input, req.signal)
      return Response.json({ ...receipt, modelSelectionCommitted: true }, { status: 201 })
    }
    const provider = await writer.addProvider(input, req.signal)
    return Response.json({ provider }, { status: 201 })
  } catch (err) {
    if (err instanceof z.ZodError) throw ApiError.badRequest(err.issues.map((i) => i.message).join('; '))
    throw err
  }
}

async function handleUpdate(req: Request, id: string, writer: ProviderService): Promise<Response> {
  const body = await parseJsonBody(req)
  try {
    const input = UpdateRequestSchema.parse(body)
    const needsReceipt = input.activateOnSave || input.expectedRevision !== undefined
      || input.models !== undefined || input.model1mSupport !== undefined
    const receipt = needsReceipt
      ? await writer.updateProviderWithReceipt(id, input, req.signal)
      : { provider: await writer.updateProvider(id, input, req.signal) }
    // The service owns the selection, including preserving a user's existing pick.
    return Response.json({ ...receipt, modelSelectionCommitted: true })
  } catch (err) {
    if (err instanceof z.ZodError) throw ApiError.badRequest(err.issues.map((i) => i.message).join('; '))
    throw err
  }
}

async function handleCcSwitchScan(): Promise<Response> {
  const { providers } = await providerService.listProviders()
  const scan = await readCcSwitchProviders({ existingProviders: providers })
  // Full API keys stay server-side; the client only ever sees masked previews.
  return Response.json(toCcSwitchScanResult(scan))
}

async function handleCcSwitchImport(req: Request, writer: ProviderService): Promise<Response> {
  const body = await parseJsonBody(req)
  try {
    const input = CcSwitchImportSchema.parse(body)
    const { providers } = await providerService.listProviders()
    const scan = await readCcSwitchProviders({ existingProviders: providers })
    const { inputs, skipped } = resolveCcSwitchImports(scan, input.sourceIds)
    const imported = await writer.importProviders(inputs, req.signal)
    return Response.json({ imported, skipped })
  } catch (err) {
    if (err instanceof z.ZodError) throw ApiError.badRequest(err.issues.map((i) => i.message).join('; '))
    throw err
  }
}

async function handleFetchModels(req: Request): Promise<Response> {
  const body = await parseJsonBody(req)
  try {
    const input = FetchProviderModelsSchema.parse(body)
    // Upstream failures are reported as 200 + { ok: false }, like testProvider.
    const result = await fetchProviderModels(input)
    const isMainStation = input.presetId === 'echoflowai' || input.baseUrl.trim().replace(/\/+$/, '') === ECHOFLOW_BASE_URLS.main
    if (!isMainStation) return Response.json(result)
    const priced = await applyMainStationPricingFilter(result, ECHOFLOW_BASE_URLS.main, { enabled: !input.raw })
    if (priced.ok) {
      const capabilityMap = await fetchMainStationCapabilityMap(new MainStationContentClient(), { providerScope: 'echoflow' })
      if (capabilityMap.size > 0) priced.models = applyMissingCapabilityLimits(priced.models, capabilityMap)
    }
    return Response.json(priced)
  } catch (err) {
    if (err instanceof z.ZodError) throw ApiError.badRequest(err.issues.map((i) => i.message).join('; '))
    throw err
  }
}

async function handleReorder(req: Request, writer: ProviderService): Promise<Response> {
  const body = await parseJsonBody(req)
  try {
    const input = ReorderProvidersSchema.parse(body)
    const { providers, providerOrder } = await writer.reorderProviders(input.orderedIds, req.signal)
    return Response.json({ providers: providers.map(editorRecord), providerOrder })
  } catch (err) {
    if (err instanceof z.ZodError) throw ApiError.badRequest(err.issues.map((i) => i.message).join('; '))
    throw err
  }
}

async function handleTestUnsaved(req: Request): Promise<Response> {
  const body = await parseJsonBody(req)
  try {
    const input = TestProviderSchema.parse(body)
    const result = await providerService.testProviderConfig(input)
    if (!result.connectivity.success || result.proxy?.success === false) {
      void diagnosticsService.recordEvent({
        type: 'provider_test_failed',
        severity: 'warn',
        summary: result.connectivity.error || result.proxy?.error || 'Provider test failed',
        details: {
          providerId: null,
          baseUrl: input.baseUrl,
          apiFormat: input.apiFormat,
          modelId: input.modelId,
          connectivity: result.connectivity,
          proxy: result.proxy,
        },
      })
    }
    return Response.json({ result })
  } catch (err) {
    if (!(err instanceof z.ZodError)) {
      void diagnosticsService.recordEvent({
        type: 'provider_test_failed',
        severity: 'warn',
        summary: err instanceof Error ? err.message : String(err),
        details: { providerId: null, error: err },
      })
    }
    if (err instanceof z.ZodError) throw ApiError.badRequest(err.issues.map((i) => i.message).join('; '))
    throw err
  }
}

/**
 * `providerId` scopes the auth check to one provider: a saved provider id or a
 * built-in id (`claude-official`, `openai-official`, ...). Absent or blank keeps
 * the global-default check. The value is only compared with known ids; it is
 * never used as a path, logged, or echoed back.
 */
function readAuthStatusProviderId(url: URL): string | undefined {
  const providerId = url.searchParams.get('providerId')?.trim()
  return providerId ? providerId : undefined
}

async function parseJsonBody(req: Request): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await req.json()
    if (body && typeof body === 'object' && !Array.isArray(body)) return body as Record<string, unknown>
  } catch {
    throw ApiError.badRequest('Invalid JSON body')
  }
  throw ApiError.badRequest('Expected a JSON object')
}

function methodNotAllowed(method: string): ApiError {
  return new ApiError(405, `Method ${method} not allowed`, 'METHOD_NOT_ALLOWED')
}
