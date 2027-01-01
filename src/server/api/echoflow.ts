import { timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import {
  ECHOFLOW_BASE_URLS, echoFlowAccountService as service, EchoFlowApiError, type EchoFlowEndpoint,
  formatEchoFlowQuota, isApplicationTokenName, isMaskedApplicationToken, maskKey, toTokenSummary, usableKey,
} from '../services/echoflowApiService.js'
import {
  legacyMainTarget, providerEditRevision, ProviderService, toPublicProvider,
  type ExpectedEchoFlowProvider, type LegacyMainTarget,
} from '../services/providerService.js'
import { ECHOFLOW_MAIN_FREE_BASE_URL, EchoFlowMainFreeError, echoFlowMainFreeService } from '../services/echoFlowMainFreeService.js'
import { echoFlowDesktopAuthService } from '../services/echoFlowDesktopAuthService.js'
import { fetchProviderModels } from '../services/providerModelCatalog.js'
import { ApiError, errorResponse } from '../middleware/errorHandler.js'
import { ApiFormatSchema, CreateProviderSchema, ProviderEditRevisionSchema, TestProviderSchema, type CreateProviderInput } from '../types/provider.js'
import { applyMainStationPricingFilter } from '../services/mainStationExtensions/pricing.js'
import { applyMissingCapabilityLimits, fetchMainStationCapabilityMap } from '../services/mainStationExtensions/capabilities.js'
import { MainStationContentClient } from '../services/mainStationContent/contentClient.js'

const providerService = new ProviderService()
const ECHOFLOW_PRESET_ID = 'echoflowai'
const headerString = (max: number) => z.string().max(max).regex(/^[\x20-\x7e]+$/).trim().min(1)
const userIdSchema = headerString(128)
const credentialHeaderSchema = headerString(8192)
const PrepareMainTokenSchema = z.strictObject({ userId: userIdSchema })
const channelTarget = {
  providerId: z.string().trim().min(1).optional(),
  expectedRevision: ProviderEditRevisionSchema.optional(),
}

function expectedProvider({ providerId, expectedRevision }: Partial<ExpectedEchoFlowProvider>) {
  if (providerId) return { providerId, expectedRevision }
  if (expectedRevision) throw ApiError.badRequest('A revision requires a provider ID.')
}

const FreeProviderSchema = z.object({
  ...channelTarget,
  userId: userIdSchema.optional(),
  endpoint: z.literal('main').optional(),
  tokenId: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1).max(120).optional(),
})

const BindAccountSchema = z.object({
  userId: userIdSchema,
  managementToken: credentialHeaderSchema,
  endpoint: z.enum(['main', 'dedicated']).optional(),
})

const UpdateEndpointSchema = z.object({
  endpoint: z.enum(['main', 'dedicated']),
})

const AccountOwnerSchema = z.object({
  endpoint: z.enum(['main', 'dedicated']).default('main'),
  userId: userIdSchema.optional(),
})

const SelectTokenSchema = AccountOwnerSchema.extend({
  tokenId: z.string().trim().min(1),
  providerId: z.string().trim().min(1).optional(),
})

// Token-backed routes supply the credential after validation. Reuse the field
// schemas without the cross-field credential checks for direct API callers.
const EchoFlowProviderSchema = z.object(CreateProviderSchema.shape).omit({ presetId: true, apiKey: true }).extend({
  userId: userIdSchema.optional(),
  endpoint: z.enum(['main', 'dedicated']),
  tokenId: z.string().trim().min(1),
})

const EchoFlowTestSchema = z.object(TestProviderSchema.shape).omit({ apiKey: true }).extend({
  userId: userIdSchema.optional(),
  endpoint: z.enum(['main', 'dedicated']),
  tokenId: z.string().trim().min(1),
})

const EchoFlowModelsSchema = z.object({
  userId: userIdSchema.optional(),
  endpoint: z.enum(['main', 'dedicated']),
  tokenId: z.string().trim().min(1),
  raw: z.boolean().optional(),
})

const EchoFlowTokenSchema = z.object({
  endpoint: z.enum(['main', 'dedicated']),
  tokenId: z.string().trim().min(1),
})

const CreateEchoFlowTokenSchema = z.object({
  userId: userIdSchema.optional(),
  endpoint: z.enum(['main', 'dedicated']).default('main'),
  name: z.string().trim().min(1).max(64).optional(),
})

const ResetTokenKeySchema = z.object({
  userId: userIdSchema.optional(),
  endpoint: z.literal('main').default('main'),
  tokenId: z.string().trim().min(1),
})

const BindTokenKeySchema = z.object({
  userId: userIdSchema.optional(),
  endpoint: z.enum(['main', 'dedicated']).default('main'),
  tokenId: z.string().trim().min(1).max(128),
  key: z.string().trim().min(1).max(256),
})

const UpdateTokensSchema = z.object({
  userId: userIdSchema.optional(),
  endpoint: z.literal('main').default('main'),
  ids: z.array(z.string().trim().min(1)).min(1).max(100),
  updateFields: z.array(z.string().trim().min(1)).min(1).max(4),
  fields: z.object({
    name: z.string().optional(),
    groupIds: z.array(z.number().int().positive()).optional(),
    routingPriority: z.string().optional(),
    unlimitedQuota: z.boolean().optional(),
  }),
})

const REMOTE_BLOCKED_ACTIONS = new Set([
  'free-tier', 'account', 'accounts', 'balance', 'tokens', 'token-key', 'token',
  'groups', 'token-usage', 'desktop-auth', 'desktop-auth-status', 'desktop-auth-start', 'desktop-auth-cancel',
])

const keyName = z.string().trim().min(1).max(64)
const keyChange = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('add'), name: keyName, key: credentialHeaderSchema }),
  z.strictObject({ action: z.literal('rename'), id: z.uuid(), name: keyName }),
  z.strictObject({ action: z.literal('remove'), id: z.uuid() }),
])
// An explicit null means the picker was opened before any provider was bound.
export const channelWriteTarget = {
  ...channelTarget,
  providerId: channelTarget.providerId.nullable(),
}

const channelSelection = z.strictObject({
  ...channelWriteTarget,
  source: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('personal'), id: z.uuid() }),
    z.strictObject({ kind: z.literal('account'), endpoint: z.enum(['main', 'dedicated']), userId: userIdSchema, id: z.string().min(1) }),
  ]),
  model: z.string().trim().min(1).optional(),
  apiFormat: ApiFormatSchema.optional(),
  group: z.string().optional(),
})

async function catalog(endpoint: 'main' | 'dedicated', key: string, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!usableKey(key)) throw new EchoFlowApiError('token_invalid', undefined, 'enter a complete key')
  const result = await fetchProviderModels({
    baseUrl: ECHOFLOW_BASE_URLS[endpoint], apiKey: key, echoFlowCatalog: true, signal,
  })
  signal.throwIfAborted()
  if (result.ok === false) {
    if (result.errorCode === 'auth-failed') {
      throw new EchoFlowApiError('token_invalid', result.httpStatus, 'the key was rejected; check its status and permissions')
    }
    if (result.errorCode === 'network' || result.errorCode === 'timeout' || (result.httpStatus ?? 0) >= 500) {
      throw new EchoFlowApiError('service_unavailable', result.httpStatus, 'the model catalog is unavailable; retry later')
    }
    throw new EchoFlowApiError('invalid_response', result.httpStatus, 'the model catalog or its protocols are invalid; refresh the catalog')
  }
  if (!result.models.length) {
    throw new EchoFlowApiError('invalid_response', undefined, 'no models are available; check the key group and permissions')
  }
  return result
}

// Serialize only the local commit. Network reads may complete in either order.
let channelWrites = Promise.resolve()
export function commitChannel<T>(work: () => Promise<T>) {
  const result = channelWrites.then(work)
  channelWrites = result.then(() => {}, () => {})
  return result
}

async function changePersonalKey(input: z.infer<typeof keyChange>, signal: AbortSignal) {
  if (input.action === 'add') {
    const { group } = await catalog('dedicated', input.key, signal)
    return commitChannel(() => {
      signal.throwIfAborted()
      return service.updatePersonalKey({ name: input.name, key: input.key, group })
    })
  }
  return commitChannel(async () => {
    signal.throwIfAborted()
    if (input.action === 'rename') return service.updatePersonalKey({ id: input.id, name: input.name })
    const key = await service.personalKey(input.id)
    const { providers, activeId } = await providerService.listProviders()
    const linked = providers.filter(provider => {
      const source = provider.credentialSource
      return provider.presetId === ECHOFLOW_PRESET_ID && provider.baseUrl === ECHOFLOW_BASE_URLS.dedicated &&
        provider.apiKey === key.key && source?.kind === 'echoflow-token' && source.endpoint === 'dedicated' &&
        source.personal === true && source.accountId === undefined && source.tokenId === input.id
    })
    if (linked.some(provider => provider.id === activeId)) {
      throw ApiError.conflict('Switch the active provider before removing this key.')
    }
    return service.commitPersonalKey({ id: input.id }, async summary => {
      signal.throwIfAborted()
      await providerService.deleteProviders(linked.map(provider => provider.id), signal)
      return summary
    })
  })
}

type ChannelSelection = z.infer<typeof channelSelection>

async function saveKeyProvider(config: CreateProviderInput, signal: AbortSignal, target?: ExpectedEchoFlowProvider | null) {
  try {
    return await providerService.configureEchoFlowKey(config, signal, target)
  } catch (error) {
    // The index writer can wrap a cancelled write in a storage error.
    signal.throwIfAborted()
    throw error
  }
}

// Order saves for the same credential from the start of catalog validation.
// A slow model lookup on one line should not block the other line.
const pendingSaves = new Map<string, Promise<void>>()
async function configureChannel(input: ChannelSelection, request: AbortSignal) {
  const { source } = input
  const signal = source.kind === 'account'
    ? AbortSignal.any([request, service.accountSignal(source.endpoint)])
    : request
  if (input.expectedRevision && !input.providerId) throw ApiError.badRequest('A revision requires a provider ID.')
  if (!input.model) return verifyChannel(input, signal)
  const key = JSON.stringify(source)
  const previous = pendingSaves.get(key) ?? Promise.resolve()
  const result = previous.then(() => verifyChannel(input, signal))
  const tracked = result.then(() => {}, () => {})
  pendingSaves.set(key, tracked)
  try {
    return await result
  } finally {
    if (pendingSaves.get(key) === tracked) pendingSaves.delete(key)
  }
}

async function verifyChannel(input: ChannelSelection, signal: AbortSignal) {
  const { source, model } = input
  signal.throwIfAborted()
  const endpoint = source.kind === 'personal' ? 'dedicated' : source.endpoint
  const readToken = () => source.kind === 'personal'
    ? service.personalKey(source.id)
    : service.selectAccountToken(source.endpoint, source.id, source.userId)
  const token = await readToken()
  const { models, group } = await catalog(endpoint, token.key, signal)
  const currentGroup = source.kind === 'personal' ? group : group ?? token.group
  return commitChannel(async () => {
    const current = await readToken()
    signal.throwIfAborted()
    if (token.key !== current.key || current.group !== token.group || current.automatic !== token.automatic) {
      throw new EchoFlowApiError('token_invalid', undefined, 'the token changed; refresh the catalog')
    }
    if (!model) {
      if (source.kind === 'personal' && currentGroup !== current.group) {
        await service.updatePersonalKey({ id: source.id, group: currentGroup })
      }
      // The editor must pin a legacy mapping by revision before it can change
      // a model. The public token preview alone cannot identify that mapping.
      const target = source.kind === 'account' && endpoint === 'main'
        ? legacyMainTarget(await providerService.listProviders(), source.userId, current) : undefined
      signal.throwIfAborted()
      return {
        models, group: currentGroup, supportsProviderTarget: true,
        ...(target && { providerId: target.provider.id, editRevision: providerEditRevision(target.provider) }),
      }
    }
    const selected = models.find(item => item.id === model)
    if (!selected || currentGroup !== input.group) {
      throw new EchoFlowApiError('invalid_response', undefined, 'the group or model changed; refresh and select a model again')
    }
    const protocol = selected.protocol === 'anthropic_messages' ? 'anthropic' : selected.protocol
    const format = ApiFormatSchema.safeParse(protocol ?? input.apiFormat)
    if (!format.success || (input.apiFormat && input.apiFormat !== format.data)) {
      throw new EchoFlowApiError('invalid_response', undefined, 'select a supported protocol for this model')
    }
    const { providerId, expectedRevision } = input
    const target = providerId === null ? null : expectedProvider({ providerId, expectedRevision })
    const stationName = endpoint === 'main' ? 'EchoFlow' : 'EchoFlow SiHub'
    const save = () => saveKeyProvider({
      name: endpoint === 'main' && isApplicationTokenName(current.name)
        ? 'EchoFlow SiHub 主站计费'
        : `${stationName} · ${current.name}`,
      presetId: ECHOFLOW_PRESET_ID, baseUrl: ECHOFLOW_BASE_URLS[endpoint],
      credentialSource: {
        kind: 'echoflow-token', endpoint, tokenId: current.id, tokenName: current.name,
        ...(source.kind === 'personal' ? { personal: true as const } : { accountId: source.userId }),
      },
      apiKey: current.key, apiFormat: format.data, authStrategy: 'auth_token', runtimeKind: 'anthropic_compatible',
      models: { main: model, haiku: model, sonnet: model, opus: model },
    }, signal, target)
    const id = source.kind === 'personal'
      ? await service.commitPersonalKey({ id: source.id, group: currentGroup }, save)
      : await save()
    return { id, models, group: currentGroup }
  })
}

const EchoFlowHeaderValue = headerString(512)
const EchoFlowAccountCredentialSchema = z.discriminatedUnion('kind', [
  z.object({
    endpoint: z.enum(['main', 'dedicated']).default('main'),
    kind: z.literal('session'),
    cookie: headerString(16 * 1024),
    userId: userIdSchema,
    // The sign-in window's own client identity. The gateway binds the session
    // to it, so the server has to replay it on every later call.
    userAgent: EchoFlowHeaderValue.optional(),
    acceptLanguage: EchoFlowHeaderValue.optional(),
  }),
  z.object({
    endpoint: z.literal('dedicated'),
    kind: z.literal('bearer'),
    accessToken: credentialHeaderSchema,
    userId: userIdSchema,
  }),
])

export function rateLimitResponse(error: { retryAfter?: string; retryAfterMs?: string }) {
  const headers = new Headers({ 'Cache-Control': 'no-store' })
  if (error.retryAfter) headers.set('Retry-After', error.retryAfter)
  if (error.retryAfterMs) headers.set('Retry-After-Ms', error.retryAfterMs)
  return Response.json({ error: 'rate_limited' }, { status: 429, headers })
}

export function hasSiteSessionBridgeToken(req: Request): boolean {
  const expected = process.env.ECHOFLOW_SITE_SESSION_BRIDGE_TOKEN ?? ''
  const supplied = req.headers.get('x-echoflow-site-session-bridge') ?? ''
  const expectedBytes = Buffer.from(expected)
  const suppliedBytes = Buffer.from(supplied)
  return expectedBytes.length > 0
    && expectedBytes.length === suppliedBytes.length
    && timingSafeEqual(expectedBytes, suppliedBytes)
}

/** Reuse an existing main-station binding only for the same account and billing mode. */
async function boundMainToken(userId: string, kind: 'echoflow-main-free' | 'echoflow-token', prepare?: AbortSignal): Promise<{
  tokenId: string
  legacy?: LegacyMainTarget
} | undefined> {
  const { providers, activeId } = await providerService.listProviders()
  const baseUrl = kind === 'echoflow-main-free' ? ECHOFLOW_MAIN_FREE_BASE_URL : ECHOFLOW_BASE_URLS.main
  const matches = providers.flatMap(provider => {
    if (provider.presetId !== ECHOFLOW_PRESET_ID || provider.baseUrl !== baseUrl) return []
    const source = provider.credentialSource
    if (source?.kind !== kind || source.accountId !== userId) return []
    if (source.kind === 'echoflow-token' && (source.endpoint !== 'main' || source.personal)) return []
    return [{ active: provider.id === activeId, tokenId: source.tokenId }]
  })
  const bound = matches.find(binding => binding.active) ?? (matches.length === 1 ? matches[0] : undefined)
  if (!matches.length && kind === 'echoflow-token' && prepare) {
    const target = legacyMainTarget({ providers, activeId }, userId)
    if (!target) return
    const { provider, source } = target
    const proof = await service.confirmLegacyMainKey(userId, source.tokenId, provider.apiKey, prepare)
    if (!proof) return
    return {
      tokenId: source.tokenId,
      legacy: { providerId: provider.id, expectedRevision: providerEditRevision(provider), ...proof },
    }
  }
  if (!bound) return undefined
  const account = await service.getAccount('main')
  const token = account?.tokens?.find(candidate => candidate.id === bound.tokenId)
  if (!token || !isMaskedApplicationToken(token)) return bound
  if (!prepare) return
  // Returning to an account can leave only the mask in the account list, while
  // an existing paid mapping still holds its key. Verify ownership before reuse.
  const saved = providers.filter(provider => {
    const source = provider.credentialSource
    return provider.presetId === ECHOFLOW_PRESET_ID && provider.baseUrl === ECHOFLOW_BASE_URLS.main &&
      source?.kind === 'echoflow-token' && !source.personal && source.endpoint === 'main' &&
      source.accountId === userId && source.tokenId === bound.tokenId && usableKey(provider.apiKey)
  })
  if (!saved.length) return
  const chosen = saved.find(provider => provider.id === activeId) ?? saved[0]!
  if (chosen.id !== activeId && saved.some(provider => provider.apiKey !== chosen.apiKey)) {
    throw ApiError.conflict('Choose the billing provider before restoring its key.')
  }
  prepare.throwIfAborted()
  await service.bindAccountTokenKey('main', bound.tokenId, chosen.apiKey, userId)
  prepare.throwIfAborted()
  return bound
}

// Capture both versions before the body reveals the endpoint. Legacy callers
// can omit userId, but a delayed request must still belong to its original login.
function accountVersions() {
  return { main: service.accountVersion('main'), dedicated: service.accountVersion('dedicated') }
}

async function readAccountOwner(req: Request) {
  const emptyDelete = req.method === 'DELETE' && req.body === null
  return AccountOwnerSchema.parse(emptyDelete ? {} : await req.json().catch(() => null))
}

async function withLiveAccount<T extends { endpoint: EchoFlowEndpoint; userId?: string }>(
  readInput: () => T | Promise<T>,
  run: (input: T, userId: string, version: AbortSignal) => Promise<Response>,
): Promise<Response> {
  const versions = accountVersions()
  const input = await readInput()
  const login = versions[input.endpoint]
  if (login.pending || login.replaced) throw new EchoFlowApiError('grant_changed', 409)
  const { signal } = login
  try {
    const account = await service.getAccount(input.endpoint)
    signal.throwIfAborted()
    if (input.userId !== undefined && input.userId !== account?.userId) throw new EchoFlowApiError('grant_changed', 409)
    if (!account || account.live === false) throw new EchoFlowApiError('token_invalid')
    const result = await run(input, account.userId, signal)
    signal.throwIfAborted()
    return result
  } catch (error) {
    if (login.replaced) throw new EchoFlowApiError('grant_changed', 409)
    throw error
  }
}

// The upstream Key has already been stored. A failed provider publication
// remains pending on the account and can be retried by an account refresh.
async function publishAccountKey(endpoint: EchoFlowEndpoint, tokenId: string, userId: string, version: AbortSignal) {
  try {
    await commitChannel(async () => {
      version.throwIfAborted()
      await service.syncAccountTokenKey(endpoint, tokenId, userId, key =>
        providerService.updateEchoFlowAccountTokenKey(endpoint, tokenId, userId, key, version))
    })
  } catch (error) {
    version.throwIfAborted()
    if (error instanceof EchoFlowApiError && error.code === 'grant_changed') throw error
    throw new ApiError(503, 'Refresh the account to finish syncing the saved API key.', 'key_sync_pending')
  }
}

async function disconnectAccount(req: Request) {
  const versions = accountVersions()
  const { endpoint, userId } = await readAccountOwner(req)
  const { pending, signal } = versions[endpoint]
  // Legacy DELETE is idempotent when its login has already gone away.
  const replaced = () => userId === undefined
    ? Response.json({ ok: true })
    : Response.json({ error: 'grant_changed' }, { status: 409 })
  if (pending || signal.aborted) return replaced()
  const account = await service.getAccount(endpoint)
  if (signal.aborted || (userId !== undefined && userId !== account?.userId)) return replaced()
  // Even an expired account may be disconnected. Verify the owner before
  // removing its device credential, then recheck after the remote revoke.
  if (endpoint === 'main') await echoFlowMainFreeService.revoke()
  if (signal.aborted) return replaced()
  try {
    await service.disconnectAccount(endpoint, account?.userId)
  } catch (error) {
    if (error instanceof EchoFlowApiError && error.code === 'grant_changed') return replaced()
    throw error
  }
  return Response.json({ ok: true })
}

export async function handleEchoFlowApi(
  req: Request,
  _url: URL,
  segments: string[],
  context: { remoteBrowser?: boolean } = {},
): Promise<Response> {
  try {
    const action = segments[2]

    if (context.remoteBrowser && (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) || REMOTE_BLOCKED_ACTIONS.has(action ?? ''))) {
      return Response.json({ error: 'desktop_only' }, { status: 403 })
    }

    if (action === 'personal-keys' || action === 'channel') {
      if (context.remoteBrowser) return Response.json({ error: 'desktop_only' }, { status: 403 })
      const headers = { 'Cache-Control': 'no-store' }
      if (action === 'personal-keys' && req.method === 'GET') {
        return Response.json({ keys: await service.personalKeys() }, { headers })
      }
      if (req.method !== 'POST') return Response.json({ error: 'invalid_request' }, { status: 405 })
      const body: unknown = await req.json().catch(() => null)
      const result = action === 'personal-keys'
        ? { key: await changePersonalKey(keyChange.parse(body), req.signal) }
        : await configureChannel(channelSelection.parse(body), req.signal)
      return Response.json(result, { headers })
    }

    if (!action && req.method === 'GET') {
      const accounts = await service.getAccounts()
      return Response.json({ account: accounts.main, accounts })
    }

    if (action === 'account' && segments[3] === 'credential' && req.method === 'POST') {
      if (context.remoteBrowser) return Response.json({ error: 'desktop_only' }, { status: 403 })
      if (!hasSiteSessionBridgeToken(req)) return Response.json({ error: 'desktop_bridge_required' }, { status: 403 })
      const input = EchoFlowAccountCredentialSchema.parse(await req.json())
      return Response.json({
        account: await service.setCredential(
          input.endpoint,
          input.kind === 'session'
            ? {
                kind: 'session',
                userId: input.userId,
                cookie: input.cookie,
                ...(input.userAgent
                  ? { browser: { userAgent: input.userAgent, ...(input.acceptLanguage ? { acceptLanguage: input.acceptLanguage } : {}) } }
                  : {}),
              }
            : { kind: 'bearer', userId: input.userId, accessToken: input.accessToken },
        ),
      })
    }

    if (action === 'account') {
      if (req.method === 'POST') {
        const input = BindAccountSchema.parse(await req.json())
        return Response.json({ account: await service.bindAccount(input.userId, input.managementToken, input.endpoint) })
      }
      if (req.method === 'PUT') {
        return await withLiveAccount(() => readAccountOwner(req), async ({ endpoint }, userId, version) => {
          const account = await service.refreshAccount(endpoint, userId)
          const pending = account.tokens?.filter(token => token.pendingProviderSync) ?? []
          if (!pending.length) return Response.json({ account })
          for (const token of pending) await publishAccountKey(endpoint, token.id, userId, version)
          return Response.json({ account: await service.getAccount(endpoint) })
        })
      }
      if (req.method === 'DELETE') return await disconnectAccount(req)
      if (req.method === 'PATCH') {
        const input = UpdateEndpointSchema.parse(await req.json())
        return Response.json({ account: await service.updateEndpoint(input.endpoint) })
      }
    }

    if (action === 'provider' && req.method === 'POST') {
      const input = EchoFlowProviderSchema.parse(await req.json())
      const { endpoint, tokenId, userId, ...providerInput } = input
      const signal = AbortSignal.any([req.signal, service.accountSignal(endpoint)])
      const provider = await commitChannel(async () => {
        const token = await service.selectAccountToken(endpoint, tokenId, userId)
        signal.throwIfAborted()
        const config: CreateProviderInput = {
          ...providerInput,
          presetId: ECHOFLOW_PRESET_ID,
          apiKey: token.key,
          credentialSource: {
            kind: 'echoflow-token',
            ...(userId && { accountId: userId }),
            endpoint,
            tokenId: token.id,
            tokenName: token.name,
          },
          baseUrl: ECHOFLOW_BASE_URLS[endpoint],
        }
        if (!userId) return providerService.addProvider(config)
        const id = await saveKeyProvider(config, signal)
        return providerService.getProvider(id)
      })
      return Response.json({ provider: toPublicProvider(provider) }, { status: 201 })
    }

    if (action === 'prepare-main-token' && req.method === 'POST') {
      const attempt = service.beginDeviceTokenAttempt('main')
      const { userId } = PrepareMainTokenSchema.parse(await req.json().catch(() => null))
      const signal = AbortSignal.any([req.signal, attempt.credential])
      const bound = await boundMainToken(userId, 'echoflow-token', signal)
      const target = bound?.legacy
      const token = await service.getOrPrepareDeviceToken('main', {
        userId, tokenId: bound?.tokenId, signal: target?.signal ?? signal, createIfNeeded: !target,
      }, attempt)
      const attached = target && await commitChannel(() =>
        providerService.attachLegacyMainOwner(target, userId, token.id, token.key))
      signal.throwIfAborted()
      return Response.json({ token: toTokenSummary(token), ...attached }, { headers: { 'Cache-Control': 'no-store' } })
    }

    if (action === 'free-tier' && req.method === 'GET') {
      const userId = userIdSchema.optional().parse(_url.searchParams.get('userId') ?? undefined)
      const read = async () => {
        const login = service.liveSessionCredential('main')
        const { signal } = service.accountVersion('main')
        const tokenId = login && (await boundMainToken(login.userId, 'echoflow-main-free'))?.tokenId
        const status = await echoFlowMainFreeService.status(
          _url.searchParams.get('refresh') === '1', AbortSignal.any([req.signal, signal]), tokenId ?? undefined,
        )
        return Response.json({ status }, { headers: { 'Cache-Control': 'no-store' } })
      }
      // Legacy callers may query the signed-out state. A named account must
      // still own this request when the refreshed allowance comes back.
      if (userId === undefined) return await read()
      return await withLiveAccount(() => ({ endpoint: 'main', userId }), read)
    }

    if (action === 'free-provider' && req.method === 'POST') {
      const attempt = service.beginDeviceTokenAttempt('main')
      const input = FreeProviderSchema.parse(await req.json().catch(() => null))
      const prepareSignal = AbortSignal.any([req.signal, attempt.credential])
      const login = service.liveSessionCredential('main')
      if (!login || (input.userId !== undefined && input.userId !== login.userId)) {
        throw new EchoFlowMainFreeError('session_required')
      }
      const expected = expectedProvider(input)
      if (expected && !input.tokenId) throw ApiError.badRequest('A targeted sync requires a token ID.')
      input.tokenId ??= (await boundMainToken(login.userId, 'echoflow-main-free', prepareSignal))?.tokenId
      const prepared = await echoFlowMainFreeService.prepareProvider(input, prepareSignal, attempt)
      const signal = AbortSignal.any([prepareSignal, service.accountSignal('main')])
      signal.throwIfAborted()
      const account = await service.getAccount('main')
      if (!account || account.live === false || account.userId !== prepared.source.accountId) {
        throw new EchoFlowApiError('token_invalid', undefined, 'the signed-in account changed; refresh the account')
      }
      await service.selectAccountToken('main', prepared.source.tokenId, prepared.source.accountId)
      signal.throwIfAborted()
      const id = await commitChannel(() => providerService.configureEchoFlowMainFree(
        prepared.source,
        prepared.main,
        signal,
        input.name,
        input.model ? 'select' : 'sync',
        expected,
      ))
      const provider = await providerService.getProvider(id)
      return Response.json({
        provider: { ...toPublicProvider(provider), editRevision: providerEditRevision(provider) },
      }, { status: 201 })
    }

    if (action === 'reset-token-key' && req.method === 'POST') {
      return await withLiveAccount(async () => ResetTokenKeySchema.parse(await req.json()), async (input, userId, version) => {
        const token = await service.resetAccountTokenKey(input.endpoint, input.tokenId, userId, true)
        await publishAccountKey(input.endpoint, token.id, userId, version)
        return Response.json({ token: { id: token.id, name: token.name, keyPreview: maskKey(token.key) } })
      })
    }

    if (action === 'create-token' && req.method === 'POST') {
      return await withLiveAccount(async () => CreateEchoFlowTokenSchema.parse(await req.json()), async (input, userId) => {
        const account = await service.createAccountToken(input.endpoint, input.name, userId)
        return Response.json({ account })
      })
    }

    if (action === 'bind-token-key' && req.method === 'POST') {
      return await withLiveAccount(async () => BindTokenKeySchema.parse(await req.json()), async (input, userId, version) => {
        const token = await service.bindAccountTokenKey(input.endpoint, input.tokenId, input.key, userId, true)
        await publishAccountKey(input.endpoint, token.id, userId, version)
        const account = await service.getAccount(input.endpoint)
        const current = account?.tokens?.find(item => item.id === token.id)
        if (!current || account?.userId !== userId) throw new EchoFlowApiError('grant_changed', 409)
        return Response.json({ token: current })
      })
    }

    if (action === 'update-tokens' && req.method === 'PUT') {
      return await withLiveAccount(async () => UpdateTokensSchema.parse(await req.json()), async (input, userId) => {
        const tokens = await service.updateAccountTokens(input.endpoint, input, userId)
        return Response.json({ tokens })
      })
    }

    if (action === 'groups' && req.method === 'GET') {
      const endpoint = z.enum(['main', 'dedicated']).default('main').parse(_url.searchParams.get('endpoint') ?? 'main')
      const userId = userIdSchema.optional().parse(_url.searchParams.get('userId') ?? undefined)
      return await withLiveAccount(() => ({ endpoint, userId }), async (_, owner) => {
        const groups = await service.listAccountGroups(endpoint, owner)
        return Response.json(groups, { headers: { 'Cache-Control': 'no-store' } })
      })
    }

    if (action === 'token-usage' && req.method === 'GET') {
      const params = _url.searchParams
      const userId = userIdSchema.optional().parse(params.get('userId') ?? undefined)
      return await withLiveAccount(() => ({ endpoint: 'main', userId }), async (_, owner) => {
        const version = service.accountSignal('main')
        const startRaw = params.get('startTimestamp')
        const endRaw = params.get('endTimestamp')
        const result = await service.getAccountTokenUsage('main', {
          ...(startRaw !== null ? { startTimestamp: Number(startRaw) } : {}),
          ...(endRaw !== null ? { endTimestamp: Number(endRaw) } : {}),
        }, owner)
        version.throwIfAborted()
        const [account, currency] = await Promise.all([service.getAccount('main'), service.getStationCurrency('main', true)])
        version.throwIfAborted()
        if (account?.userId !== owner) throw new EchoFlowApiError('grant_changed', 409)
        const tokenUsage: Record<string, number> = Object.create(null)
        const tokenUsageText: Record<string, string> = Object.create(null)
        for (const token of account.tokens ?? []) {
          const usage = result.usage[token.name]
          if (typeof usage !== 'number') continue
          tokenUsage[token.id] = usage
          tokenUsageText[token.id] = formatEchoFlowQuota(usage, currency)
        }
        return Response.json({ ...result, tokenUsage, tokenUsageText }, { headers: { 'Cache-Control': 'no-store' } })
      })
    }

    if (action === 'desktop-auth-start' && req.method === 'POST') {
      const result = await echoFlowDesktopAuthService.startDesktopAuth()
      return Response.json(result, { headers: { 'Cache-Control': 'no-store' } })
    }

    if (action === 'desktop-auth-status' && req.method === 'GET') {
      const attemptId = _url.searchParams.get('attemptId') ?? ''
      if (!attemptId || attemptId.length > 128) return Response.json({ error: 'invalid_request' }, { status: 400 })
      const includeProgress = _url.searchParams.get('progress') === '1'
      return Response.json(echoFlowDesktopAuthService.getDesktopAuthStatus(attemptId, includeProgress), { headers: { 'Cache-Control': 'no-store' } })
    }

    if (action === 'desktop-auth-cancel' && req.method === 'POST') {
      const input = z.object({ attemptId: z.string().trim().min(1).max(128) }).parse(await req.json())
      return Response.json(echoFlowDesktopAuthService.cancelDesktopAuth(input.attemptId), { headers: { 'Cache-Control': 'no-store' } })
    }

    if (action === 'token' && req.method === 'POST') {
      const input = EchoFlowTokenSchema.parse(await req.json())
      const token = await service.selectAccountToken(input.endpoint, input.tokenId)
      return Response.json({ token: { id: token.id, name: token.name, key: token.key } })
    }

    if (action === 'models' && req.method === 'POST') {
      const input = EchoFlowModelsSchema.parse(await req.json())
      const token = await service.selectAccountToken(input.endpoint, input.tokenId, input.userId)
      const result = await fetchProviderModels({
        baseUrl: ECHOFLOW_BASE_URLS[input.endpoint],
        apiKey: token.key,
      })
      if (input.endpoint !== 'main') return Response.json(result)
      const priced = await applyMainStationPricingFilter(result, ECHOFLOW_BASE_URLS.main, { enabled: !input.raw })
      if (priced.ok) {
        const capabilityMap = await fetchMainStationCapabilityMap(new MainStationContentClient(), { providerScope: 'echoflow' })
          .catch(() => new Map())
        if (capabilityMap.size > 0) {
          priced.models = applyMissingCapabilityLimits(priced.models, capabilityMap)
        }
      }
      return Response.json(priced)
    }

    if (action === 'test-provider' && req.method === 'POST') {
      const input = EchoFlowTestSchema.parse(await req.json())
      const token = await service.selectAccountToken(input.endpoint, input.tokenId, input.userId)
      const { endpoint: _endpoint, tokenId: _tokenId, ...testInput } = input
      return Response.json({
        result: await providerService.testProviderConfig({
          ...testInput,
          apiKey: token.key,
          baseUrl: ECHOFLOW_BASE_URLS[input.endpoint],
        }),
      })
    }

    if (action === 'select-token' && req.method === 'POST') {
      return await withLiveAccount(async () => SelectTokenSchema.parse(await req.json()), async (input, userId) => {
        const { endpoint, tokenId, providerId } = input
        const signal = AbortSignal.any([req.signal, service.accountSignal(endpoint)])
        const token = await service.selectAccountToken(endpoint, tokenId, userId)
        if (!providerId) {
          return Response.json({ token: { id: token.id, name: token.name, keyPreview: maskKey(token.key) } })
        }
        const provider = await providerService.getProvider(providerId)
        if (provider.presetId !== ECHOFLOW_PRESET_ID) return Response.json({ error: 'invalid_provider' }, { status: 400 })
        const source = provider.credentialSource
        if (source?.kind === 'echoflow-token') {
          if (source.personal || source.endpoint !== endpoint || (source.accountId && source.accountId !== userId)) {
            throw new EchoFlowApiError('grant_changed', 409)
          }
          // Legacy sources lack an owner. Prove the old binding before changing its key.
          if (!source.accountId) {
            const original = await service.selectAccountToken(endpoint, source.tokenId, userId).catch(() => null)
            if (!original || original.key !== provider.apiKey) throw new EchoFlowApiError('grant_changed', 409)
          }
        }
        signal.throwIfAborted()
        const updated = await providerService.updateProvider(providerId, {
          expectedRevision: providerEditRevision(provider),
          apiKey: token.key,
          baseUrl: ECHOFLOW_BASE_URLS[endpoint],
          credentialSource: { kind: 'echoflow-token', endpoint, tokenId: token.id, tokenName: token.name, accountId: userId },
        }, signal)
        return Response.json({ provider: { id: updated.id } })
      })
    }

    return Response.json({ error: 'not_found' }, { status: 404 })
  } catch (error) {
    if (error instanceof z.ZodError) {
      return Response.json({ error: 'invalid_request' }, { status: 400 })
    }
    if (error instanceof EchoFlowMainFreeError) {
      if (error.code === 'rate_limited') return rateLimitResponse(error)
      const httpStatus = error.code === 'quota_exhausted' ? 429
        : error.code === 'model_not_free' ? 400
        : error.code === 'session_required' || error.code === 'token_unavailable' ? 400
          : 502
      return Response.json(
        { error: error.code, ...(error.detail ? { detail: error.detail } : {}) },
        { status: httpStatus },
      )
    }
    if (error instanceof EchoFlowApiError) {
      if (error.code === 'grant_changed' || error.code === 'token_reset_in_progress') {
        return Response.json({ error: error.code }, { status: 409 })
      }
      if (error.code === 'rate_limited' || error.status === 429) return rateLimitResponse(error)
      const httpStatus = ['token_invalid', 'token_unavailable', 'invalid_request', 'invalid_key_format', 'token_key_mismatch'].includes(error.code) ? 400 : 502
      return Response.json(
        { error: error.code, ...(error.detail ? { detail: error.detail } : {}) },
        { status: httpStatus },
      )
    }
    return errorResponse(error)
  }
}
