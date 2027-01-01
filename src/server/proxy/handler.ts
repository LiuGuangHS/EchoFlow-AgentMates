/**
 * Proxy Handler — protocol-translating reverse proxy for OpenAI-compatible APIs.
 *
 * Receives Anthropic Messages API requests from the CLI, transforms them to
 * OpenAI Chat Completions or Responses API format, forwards to the upstream
 * provider, and transforms the response back to Anthropic format.
 *
 * Derived from cc-switch (https://github.com/farion1231/cc-switch)
 * Original work by Jason Young, MIT License
 */

import { getOpenAIPolicyError } from '../../services/openaiAuth/policyError.js'
import { cloudResponseToAnthropic, openaiTarget, prepareCloudRequest, type CloudTarget } from './cloudProtocol.js'
import { cloudErrorRedactor, cloudErrorType, cloudFailure, redactCloudStreamErrors } from './cloudErrors.js'
import { isAzureOpenAIEndpoint } from './openaiEndpoint.js'
import { normalizeAnthropicBaseUrl } from '../../services/api/anthropicBaseUrl.js'
import { usageCostCurrency, USAGE_COST_CURRENCY_HEADER } from '../../services/api/emptyUsage.js'
import { buildProviderMediaFetch } from '../../services/api/providerMedia/fetch.js'
import type { ApiAttemptBudget } from '../../services/api/withRetry.js'
import { createGunzip, createInflate } from 'node:zlib'
import { isDeepStrictEqual } from 'node:util'

import { AGENT_BINDINGS_PATH, isLocalAgentProxyAuthorized } from '../localAccessAuth.js'
import { ApiError } from '../middleware/errorHandler.js'
import { getEchoFlowConfigDir } from '../services/echoFlowConfigRoot.js'
import { accountProxyRevision, readSavedProviderRuntime, usesAccountProxy } from '../services/providerRuntimeEnv.js'
import { beginProviderTrace, isProcessProxyReference, ProviderService, type ProviderProcessBinding, type ProxyProvider } from '../services/providerService.js'
import { EchoFlowSiHubError, echoFlowSiHubOAuthService } from '../services/echoFlowSiHubOAuthService.js'
import { EchoFlowMainFreeError, echoFlowMainFreeService } from '../services/echoFlowMainFreeService.js'
import { EchoFlowApiError, echoFlowAccountService, echoFlowRetryHeader } from '../services/echoflowApiService.js'
import {
  ECHOFLOW_MAIN_FREE_STREAM_IDLE_TIMEOUT_MS,
  ECHOFLOW_MAIN_FREE_RETRY_POLICY,
  FREE_BUDGET_REFERENCE,
  FREE_SINGLE_ATTEMPT_QUERY,
  classifyEchoFlowMainFreeFailure,
  classifyEchoFlowMainFreeHttpFailure,
  echoFlowMainFreeRetryAfterMs,
  echoFlowMainFreeRetryDelayMs,
  MAX_RETRY_TIMER_MS,
  runEchoFlowMainFreeWithRetry,
  standaloneRetryKey,
  type EchoFlowMainFreeAttemptResult,
  type EchoFlowMainFreeFailure,
} from './echoFlowMainFreeRetry.js'
import { peekEchoFlowMainFreeStream } from './echoFlowMainFreeStream.js'
import { diagnosticsService } from '../services/diagnosticsService.js'
import { ProviderCredentialSourceSchema, type ProviderAuthStrategy, type SavedProvider } from '../types/provider.js'
import { resolvePromptCacheKey } from './promptCacheKey.js'
import {
  getOpenAIChatImageContentMode,
  isOpenAIChatImageRejection,
  rememberOpenAIChatTextOnlyModel,
} from './openaiChatImageSupport.js'
import {
  findOpenAIChatReasoningFieldRejection,
  getOpenAIChatUnsupportedReasoningFields,
  rememberOpenAIChatUnsupportedReasoningField,
  type OpenAIChatReasoningField,
} from './openaiChatReasoningFieldSupport.js'
import { anthropicToOpenaiChat, type OpenAIChatImageContentMode } from './transform/anthropicToOpenaiChat.js'
import { anthropicToOpenaiResponses } from './transform/anthropicToOpenaiResponses.js'
import { RequestCompatibilityError, resolveRequestCompatibility, type RequestCompatibilityOptions } from './transform/requestCompatibility.js'
import { ProtocolTraceObserver, observeProtocolStream, type ProtocolTraceTransport } from './protocolTrace.js'
import { OUTPUT_BUDGET_SOURCE_HEADER } from '../../services/api/outputBudget.js'
import { hoistToolResultMediaForCompatibility, shouldHoistNestedToolResultMedia } from './transform/anthropicMediaHoist.js'
import { openaiChatToAnthropic } from './transform/openaiChatToAnthropic.js'
import { openaiResponsesToAnthropic } from './transform/openaiResponsesToAnthropic.js'
import { isUpstreamRequestFailure, responsesRecord, responsesTerminalStop } from './transform/openaiResponsesTerminal.js'
import { openaiChatStreamToAnthropic } from './streaming/openaiChatStreamToAnthropic.js'
import { openaiResponsesStreamToAnthropic } from './streaming/openaiResponsesStreamToAnthropic.js'
import { GeminiUpstreamError, geminiErrorMessage, geminiStreamToAnthropic } from './streaming/geminiStreamToAnthropic.js'
import { bedrockConverseStreamToAnthropic } from './streaming/bedrockConverseToAnthropic.js'
import type { AnthropicRequest } from './transform/types.js'
import { getProxyFetchOptions } from '../../utils/proxy.js'
import { getInitialSettings } from '../../utils/settings/settings.js'
import {
  getNetworkProxyFetchOptions,
  loadNetworkSettings,
  type NetworkSettings,
  resolveProviderNetworkSettings,
} from '../services/networkSettings.js'
import { normalizeModelStringForAPI } from '../../utils/model/model.js'
import {
  createTraceCallId,
  createTraceBodySnapshot,
  TRACE_STREAM_CAPTURE_BYTES,
  traceCaptureService,
  type TraceBodySnapshot,
  type TraceProviderInfo,
} from '../services/traceCaptureService.js'
import { resolveModelReasoningProfile } from '../../shared/modelReasoning.js'
import { resolveEchoFlowSiHubFormat, resolveModelApiBaseUrl, resolveModelApiRule } from '../../shared/modelApiFormats.js'
import { applyUpstreamHeaders, resolveUpstreamHeaders } from './upstreamHeaders.js'
import { randomBytes } from 'node:crypto'
import { redactJson, restoreText } from './redaction.js'
import { readLocalRedactionState, type LocalRedactionState } from '../../services/localRedactionGuard.js'
import { LEGACY_INTERNAL_HEADERS } from '../../shared/brandCompatibility.js'

const providerService = new ProviderService()
type AccountProxyBinding = {
  owner: AccountProxyRoutes | 'desktop'
  signal: AbortSignal
  validate: () => void
}
const accountBindings = new WeakMap<AbortSignal, AccountProxyBinding>()

// Process references are meaningful only to the proxy that issued them.
// An Agent can be resolved twice (model selection and execution) and several
// Agents can run alongside a CLI session without replacing its binding.
export class AccountProxyRoutes {
  private readonly routes = new Map<string | symbol, {
    configDir: string
    revision: string
    proxyPath: string
    controller: AbortController
  }>()
  bind(provider: SavedProvider, slot: string | symbol = provider.id): string | undefined {
    if (!usesAccountProxy(provider)) return
    const configDir = getEchoFlowConfigDir()
    const revision = accountProxyRevision(provider)
    const current = this.routes.get(slot)
    if (current?.configDir === configDir && current.revision === revision) return current.proxyPath
    current?.controller.abort()

    const capture: { binding?: ProviderProcessBinding } = {}
    let env: Record<string, string>
    try {
      env = providerService.buildProviderRuntimeEnv(provider, capture)
    } catch (error) {
      if (error instanceof ApiError && error.statusCode === 400) return
      if (error instanceof EchoFlowApiError && error.code === 'token_invalid') return
      throw error
    }
    if (!capture.binding) return
    const { controller } = capture.binding
    const proxyPath = new URL(env.ANTHROPIC_BASE_URL!).pathname
    this.routes.set(slot, { configDir, revision, proxyPath, controller })
    controller.signal.addEventListener('abort', () => this.routes.delete(slot), { once: true })
    // A peer can replace the source during credential lookup or backoff.
    const validate = () => {
      const saved = configDir === getEchoFlowConfigDir() && readSavedProviderRuntime(configDir, provider.id)
      if (!saved || accountProxyRevision(saved.provider) !== revision) controller.abort()
    }
    accountBindings.set(controller.signal, { owner: this, signal: controller.signal, validate })
    return proxyPath
  }

  retire(slot: string | symbol) {
    this.routes.get(slot)?.controller.abort()
  }

  clear() {
    for (const route of this.routes.values()) route.controller.abort()
  }
}

const hostAgents = new AccountProxyRoutes()

function processAccountBinding(config: ProxyProvider & ProxyBinding): AccountProxyBinding | undefined {
  const { bindingSignal } = config
  if (!bindingSignal) return
  const binding = accountBindings.get(bindingSignal)
  const source = config.echoflowMainFree ?? config.echoflowsihub
  if (binding || !source || config.validateBinding) return binding

  // Desktop processes are registered by ProviderService. A peer deleting
  // their source cannot abort the host's in-memory signal. Remember the
  // revocation for the lifetime of this reference, including after repair.
  const root = getEchoFlowConfigDir()
  const preset = config.echoflowMainFree ? 'echoflowai' : 'echoflowsihub'
  const revoked = new AbortController()
  const desktop: AccountProxyBinding = {
    owner: 'desktop',
    signal: AbortSignal.any([bindingSignal, revoked.signal]),
    validate() {
      const saved = root === getEchoFlowConfigDir() ? readSavedProviderRuntime(root, config.id)?.provider : undefined
      if (!saved || saved.presetId !== preset || saved.baseUrl !== config.baseUrl || saved.apiFormat !== config.apiFormat) {
        revoked.abort()
        return
      }
      const current = ProviderCredentialSourceSchema.safeParse(saved.credentialSource)
      if (!current.success || !isDeepStrictEqual(current.data, source)) revoked.abort()
    },
  }
  accountBindings.set(bindingSignal, desktop)
  return desktop
}

function bindHostAgent(req: Request, url: URL, clientAddress: string | null) {
  if (!isLocalAgentProxyAuthorized(req, url, ProviderService.getServerPort(), clientAddress)) {
    return new Response(null, { status: 403 })
  }
  const id = req.headers.get('x-agentmates-provider-id')
  const saved = id && readSavedProviderRuntime(getEchoFlowConfigDir(), id)
  if (!saved || !usesAccountProxy(saved.provider) ||
      req.headers.get('if-match') !== '"' + accountProxyRevision(saved.provider, req.headers.get('authorization')) + '"') {
    return expiredProviderResponse()
  }
  const path = hostAgents.bind(saved.provider)
  return path ? new Response(path, { headers: { 'cache-control': 'no-store' } }) : expiredProviderResponse()
}

// Every restore target is JSON text (a JSON body or an SSE `data:` payload), so
// a restored value has to be escaped as a JSON string or it breaks the payload.
const escapeJsonString = (value: string) => JSON.stringify(value).slice(1, -1)

// Restore placeholders in a byte stream without ever emitting half a token.
// Works for both SSE streams and finite (non-streaming) bodies.
function restoreStream(
  stream: ReadableStream<Uint8Array>,
  values: Map<string, string>,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const keep = Math.max(40, ...[...values.keys()].map(token => token.length))
  let pending = ''
  return stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const text = pending + decoder.decode(chunk, { stream: true })
      let split = Math.max(0, text.length - keep)
      // Never emit half a placeholder: a partly cut token can never be restored.
      const cut = text.slice(0, split)
      if (cut.lastIndexOf('{{') > cut.lastIndexOf('}}')) split = cut.lastIndexOf('{{')
      // Never split a surrogate pair across chunks.
      if (split > 0 && split < text.length && /[\uD800-\uDBFF]/.test(text[split - 1]) && /[\uDC00-\uDFFF]/.test(text[split])) split -= 1
      controller.enqueue(encoder.encode(restoreText(text.slice(0, split), values, escapeJsonString)))
      pending = text.slice(split)
    },
    flush(controller) {
      pending += decoder.decode()
      controller.enqueue(encoder.encode(restoreText(pending, values, escapeJsonString)))
    },
  }))
}

function restoreResponse(response: Response, values: Map<string, string>): Response {
  if (!values.size || !response.body) return response
  const headers = new Headers(response.headers)
  // The restored body is plain UTF-8 text of a different length.
  headers.delete('content-encoding')
  headers.delete('content-length')
  headers.delete('etag')
  return new Response(restoreStream(response.body, values), {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

type ProxyFetchOptions = ReturnType<typeof getProxyFetchOptions>
export type NativeModelBinding = {
  config: ProxyProvider
  signal: AbortSignal
  network: NetworkSettings
  validate: () => Promise<void>
}
type ProxyBinding = { bindingSignal?: AbortSignal; validateBinding?: () => void | Promise<void> }
type ProxyNetworkSettings = NetworkSettings & ProxyBinding & {
  native?: NativeModelBinding
  singleAttempt?: boolean
  standalone?: boolean
  standaloneBudget?: ApiAttemptBudget
  freeRelay?: boolean
  retryAfterMs?: number
  retryHeaders?: Headers
}
type ProxyAccountSnapshot = {
  main: ReturnType<typeof echoFlowAccountService.accountVersion>
  siHub: AbortSignal
  routes: AccountProxyRoutes
  clientAddress: string | null
}
// `decompress` is a Bun fetch option absent from the DOM RequestInit type.
type UpstreamRequestInit = RequestInit & ProxyFetchOptions & { decompress?: boolean }
type ResolvedProxyProvider = NonNullable<Awaited<ReturnType<ProviderService['getProviderForProxy']>>>
type ProxyTraceOwner = NonNullable<ReturnType<typeof beginProviderTrace>>
type ProxyTraceContext = {
  owner: ProxyTraceOwner
  provider: TraceProviderInfo
  anthropicRequest: AnthropicRequest
  protocolTrace?: ProtocolTraceObserver
}

const TRACE_RECORDED_ERROR_MARKER = Symbol('agentmates-trace-recorded-error')

// Per-context dedup for failures that rethrow a value that cannot carry a
// marker (stream errors may be any value, e.g. a string from
// `controller.error('...')`). The marker above still covers Error objects for
// paths that only see object throws.
const recordedTraceErrorContexts = new WeakSet<ProxyTraceContext>()

function markTraceErrorRecorded(error: unknown): void {
  if (error && typeof error === 'object') {
    try {
      Object.defineProperty(error, TRACE_RECORDED_ERROR_MARKER, {
        value: true,
        enumerable: false,
      })
    } catch {
      // Best effort only; proxy error handling must not depend on trace metadata.
    }
  }
}

function wasTraceErrorRecorded(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as Record<symbol, unknown>)[TRACE_RECORDED_ERROR_MARKER])
}

function createTimeoutController(timeoutMs: number): {
  signal: AbortSignal
  clear: () => void
} {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new DOMException('The operation timed out.', 'TimeoutError'))
  }, timeoutMs)

  return {
    signal: controller.signal,
    clear: () => clearTimeout(timer),
  }
}

async function fetchUpstreamWithTimeout(
  url: string,
  init: Omit<UpstreamRequestInit, 'signal'>,
  settings: ProxyNetworkSettings,
  isStream: boolean,
  onRequest?: (body: string, headers: Headers) => void,
): Promise<Response> {
  const { aiRequestTimeoutMs: timeoutMs, bindingSignal } = settings
  // Convert media only after the protocol transform and final authentication.
  // Observe inference sends (including recovery), never multipart uploads, so
  // completion traces describe the actual upstream request.
  const mediaFetch = buildProviderMediaFetch((async (input, requestInit) => {
    if (settings.native) {
      // Check even compatibility retries and continuations, at the last
      // boundary before a credential leaves the server.
      await settings.native.validate()
      // Bun otherwise re-reads HTTP_PROXY when policy selected a direct hop.
      const proxy = requestInit && 'proxy' in requestInit ? requestInit.proxy : undefined
      requestInit = { ...requestInit, redirect: 'error', proxy: proxy ?? false }
    }
    const requestUrl = input instanceof Request ? input.url : String(input)
    if (requestUrl === url && typeof requestInit?.body === 'string') {
      onRequest?.(requestInit.body, new Headers(requestInit.headers))
    }
    if (bindingSignal) {
      // Media uploads, compatibility retries and continuations share the process lifetime.
      const validation = settings.validateBinding?.()
      if (validation) await validation
      bindingSignal.throwIfAborted()
      const signal = requestInit?.signal ? AbortSignal.any([bindingSignal, requestInit.signal]) : bindingSignal
      requestInit = { ...requestInit, signal }
    }
    if (!settings.singleAttempt || settings.native || requestUrl !== url || init.redirect === 'error') {
      return fetch(input, requestInit)
    }
    // A fetch redirect would spend another send. Keep the target private and
    // distinguish a refused redirect from a retryable network failure.
    const response = await fetch(input, { ...requestInit, redirect: 'manual' })
    if (response.status < 300 || response.status >= 400 || !response.headers.has('location')) return response
    void response.body?.cancel().catch(() => {})
    return Response.json(
      { type: 'error', error: { type: 'api_error', message: 'Upstream redirect refused' } },
      { status: 502, headers: { 'x-should-retry': 'false' } },
    )
  }) as typeof fetch, {
    retryBudget: settings.standaloneBudget ?? (settings.singleAttempt ? { remaining: 0 } : undefined),
  })
  // Only time out the handshake on a stream. The body has its own idle timer.
  const timeout = isStream ? createTimeoutController(timeoutMs) : undefined
  settings.retryHeaders = undefined
  settings.retryAfterMs = undefined
  try {
    const response = await mediaFetch(url, {
      ...init,
      signal: timeout?.signal ?? AbortSignal.timeout(timeoutMs),
    })
    // Conversion can fail even on HTTP 200. Keep the retry directives for
    // this attempt so that a generated error respects the same restrictions.
    const now = Date.now()
    settings.retryAfterMs = echoFlowMainFreeRetryAfterMs(response.headers, now)
    settings.retryHeaders = proxyRetryHeaders(response, settings, now)
    return response
  } finally {
    timeout?.clear()
  }
}

export function withStreamIdleTimeout(
  upstream: ReadableStream<Uint8Array>,
  timeoutMs: number,
): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  const clearIdleTimer = () => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  return new ReadableStream({
    async start(controller) {
      reader = upstream.getReader()
      let timedOut = false

      const armIdleTimer = () => {
        clearIdleTimer()
        timer = setTimeout(() => {
          timedOut = true
          void reader?.cancel('stream idle timeout').catch(() => undefined)
          controller.error(new Error(`Upstream stream idle timeout after ${timeoutMs}ms`))
        }, timeoutMs)
      }

      try {
        armIdleTimer()
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (timedOut) break

          controller.enqueue(value)
          armIdleTimer()
        }
        clearIdleTimer()
        if (!timedOut) controller.close()
      } catch (err) {
        clearIdleTimer()
        if (!timedOut) controller.error(err)
      } finally {
        reader?.releaseLock()
        reader = null
      }
    },
    cancel(reason) {
      clearIdleTimer()
      return reader?.cancel(reason)
    },
  })
}

export async function handleProxyRequest(
  req: Request,
  url: URL,
  // Internal auxiliary callers supply the local owner separately from the outbound identity.
  traceSessionId: string | null = req.headers.get('x-claude-code-session-id'),
  context: { routes?: AccountProxyRoutes; clientAddress?: string | null } = {},
): Promise<Response> {
  const { routes = hostAgents, clientAddress = null } = context
  if (url.pathname === AGENT_BINDINGS_PATH) {
    if (routes !== hostAgents) return new Response(null, { status: 404 })
    return bindHostAgent(req, url, clientAddress)
  }
  const accounts = {
    main: echoFlowAccountService.accountVersion('main'),
    siHub: echoFlowSiHubOAuthService.accountSignal,
    routes,
    clientAddress,
  }
  const trace = beginProviderTrace(traceSessionId, () => getInitialSettings().cleanupPeriodDays !== 0)
  return withProxyRedaction(req, (enabled, body) => handleProxyRequestInner(req, url, enabled, trace, accounts, body))
}

export function handleNativeModelRequest(req: Request, body: AnthropicRequest, native: NativeModelBinding) {
  const config = { ...native.config, bindingSignal: AbortSignal.any([native.signal, req.signal]) }
  return withProxyRedaction(req, (enabled, parsed) =>
    forwardProxyRequest(req, config.id, config, enabled, null, parsed, native), body)
}

async function withProxyRedaction(
  req: Request,
  forward: (enabled: boolean, body?: AnthropicRequest) => Promise<Response>,
  body?: AnthropicRequest,
): Promise<Response> {
  let state: LocalRedactionState
  try {
    state = readLocalRedactionState()
  } catch {
    // Fail closed: unreadable redaction settings must never produce a plaintext
    // request to an upstream provider.
    return Response.json(
      {
        type: 'error',
        error: { type: 'api_error', message: 'Local redaction settings could not be loaded' },
      },
      { status: 503 },
    )
  }

  if (!state.enabled) {
    return forward(false, body)
  }

  let redactedBody: AnthropicRequest
  let redactionValues: Map<string, string>
  try {
    const parsed: unknown = body ?? await req.clone().json()
    // A valid Anthropic Messages request is always a JSON object. Anything else
    // is unredactable: fail closed instead of forwarding it to the upstream.
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return Response.json(
        { type: 'error', error: { type: 'invalid_request_error', message: 'Invalid JSON in request body' } },
        { status: 400 },
      )
    }
    const redacted = redactJson(parsed, state.settings, randomBytes(32).toString('hex'))
    redactedBody = JSON.parse(redacted.text) as AnthropicRequest
    redactionValues = redacted.values
  } catch {
    return Response.json(
      { type: 'error', error: { type: 'invalid_request_error', message: 'Invalid JSON in request body' } },
      { status: 400 },
    )
  }

  const response = await forward(true, redactedBody)
  return restoreResponse(response, redactionValues)
}

function expiredProviderResponse(): Response {
  return Response.json(
    { type: 'error', error: { type: 'invalid_request_error', message: 'Provider binding expired. Reopen the session.' } },
    { status: 410 },
  )
}

function siHubRouteError(code: EchoFlowSiHubError['code']) {
  const headers = { 'x-should-retry': 'false' }
  if (code === 'model_unavailable') {
    return Response.json({
      type: 'error', error: { type: 'invalid_request_error', code, message: 'EchoFlow SiHub model unavailable. Select a model again.' },
    }, { status: 409, headers })
  }
  if (code === 'invalid_grant') {
    return Response.json({
      type: 'error', error: { type: 'authentication_error', message: 'Sign in to EchoFlow SiHub' },
    }, { status: 401, headers })
  }
  if (code === 'cancelled') return expiredProviderResponse()
  return Response.json({
    type: 'error', error: { type: 'api_error', message: 'Could not verify the EchoFlow SiHub model catalog' },
  }, { status: 503, headers })
}

function accountRateLimit(error: { retryAfter?: string; retryAfterMs?: string }, code = 'rate_limited') {
  const headers = new Headers({ 'x-should-retry': 'false' })
  setRetryAfter(headers, error.retryAfter, error.retryAfterMs)
  return Response.json({
    type: 'error', error: { type: 'rate_limit_error', code, message: code },
  }, { status: 429, headers })
}

function mainFreeRouteError(error: EchoFlowMainFreeError) {
  const { code, status: upstreamStatus } = error
  if (code === 'rate_limited' || code === 'quota_exhausted' || upstreamStatus === 429) return accountRateLimit(error, code)
  const headers = { 'x-should-retry': 'false' }
  const reject = (status: number, type: string, message: string = code) => Response.json({
    type: 'error', error: { type, code, message },
  }, { status, headers })
  if (code === 'model_not_free') return reject(400, 'invalid_request_error', error.detail)
  if (code === 'free_not_enabled' || upstreamStatus === 403) return reject(403, 'permission_error')
  if (code === 'session_required' || code === 'token_unavailable' || upstreamStatus === 401) {
    return reject(401, 'authentication_error', error.detail)
  }
  throw error
}

async function handleProxyRequestInner(
  req: Request,
  url: URL,
  redactionEnabled: boolean,
  trace: ProxyTraceOwner | null,
  accounts: ProxyAccountSnapshot,
  bodyOverride?: AnthropicRequest,
): Promise<Response> {
  const providerMatch = url.pathname.match(/^\/proxy\/providers\/([^/]+)\/v1\/messages$/)
  const providerId = providerMatch ? decodeURIComponent(providerMatch[1]!) : undefined
  const isActiveProxyPath = url.pathname === '/proxy/v1/messages'

  // Only handle POST /proxy/v1/messages or POST /proxy/providers/:providerId/v1/messages
  if (req.method !== 'POST' || (!isActiveProxyPath && !providerMatch)) {
    return Response.json(
      {
        error: 'Not Found',
        message: 'Proxy only handles POST /proxy/v1/messages and POST /proxy/providers/:providerId/v1/messages',
      },
      { status: 404 },
    )
  }

  // Read active/default provider config or an explicitly-scoped provider config.
  const config = await providerService.getProviderForProxy(providerId)
  if (!config) {
    if (isProcessProxyReference(providerId)) return expiredProviderResponse()
    return Response.json(
      {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: providerId
            ? `Provider "${providerId}" is not configured for proxy`
            : 'No active provider configured for proxy',
        },
      },
      { status: 400 },
    )
  }

  // Pin direct requests as well as CLI requests across body reads and retries.
  // A login change on the other station must not interrupt this request.
  const binding = processAccountBinding(config)
  // Standalone routes register their owner when issued. Other process
  // references, including desktop Keys, belong to the desktop listener.
  const listener = binding && binding.owner !== 'desktop' ? binding.owner : hostAgents
  if (config.bindingSignal && listener !== accounts.routes) return expiredProviderResponse()
  if (binding?.owner === hostAgents && !isLocalAgentProxyAuthorized(req, url, ProviderService.getServerPort(), accounts.clientAddress)) {
    return new Response(null, { status: 403 })
  }
  const processSignal = binding?.signal ?? config.bindingSignal
  if (!processSignal?.aborted) binding?.validate()
  if (processSignal?.aborted) return expiredProviderResponse()
  if (config.echoflowMainFree && accounts.main.pending) return expiredProviderResponse()
  const account = config.echoflowMainFree ? accounts.main.signal : config.echoflowsihub ? accounts.siHub : undefined
  if (account?.aborted) return expiredProviderResponse()
  const bindingSignal = account && processSignal
    ? AbortSignal.any([processSignal, account])
    : account ?? processSignal
  const bound: ResolvedProxyProvider & ProxyBinding = { ...config, bindingSignal }
  if (binding) bound.validateBinding = binding.validate
  if (!bound.validateBinding && !account && isProcessProxyReference(providerId)) {
    // The desktop owns this reference. Looking it up revalidates its saved
    // Key and aborts this same signal if another process changed the file.
    bound.validateBinding = async () => {
      await providerService.getProviderForProxy(providerId)
    }
  }
  // Protocol handlers can turn an aborted fetch or body read into a retryable
  // response. A retired process must get the same terminal error on every path.
  const response = await forwardProxyRequest(req, providerId, bound, redactionEnabled, trace, bodyOverride)
  if (!processSignal?.aborted) return response
  void response.body?.cancel().catch(() => {})
  return expiredProviderResponse()
}

async function forwardProxyRequest(
  req: Request,
  providerId: string | undefined,
  config: ResolvedProxyProvider & ProxyBinding,
  redactionEnabled: boolean,
  trace: ProxyTraceOwner | null,
  bodyOverride?: AnthropicRequest,
  native?: NativeModelBinding,
): Promise<Response> {
  // Parse request body (needed by both the anthropic-compatible path and the
  // OpenAI-transforming paths).
  let body: AnthropicRequest
  if (bodyOverride !== undefined) {
    body = bodyOverride
  } else {
    try {
      body = (await req.json()) as AnthropicRequest
    } catch {
      return Response.json(
        { type: 'error', error: { type: 'invalid_request_error', message: 'Invalid JSON in request body' } },
        { status: 400 },
      )
    }
  }

  if (config.echoflowsihub) {
    // SiHub identifies models by exact ID. Stripping a context marker could
    // turn a retired or unknown ID into a different billable model.
    if (typeof body?.model !== 'string' || !resolveEchoFlowSiHubFormat(config.echoflowsihub, body.model)) {
      return Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'Unknown EchoFlow SiHub model' } }, { status: 400 })
    }
  } else {
    body = { ...body, model: normalizeModelStringForAPI(body.model) }
  }

  const isStream = body.stream === true
  const baseUrl = config.baseUrl.replace(/\/+$/, '')
  const networkSettings: ProxyNetworkSettings = {
    ...(native?.network ?? resolveProviderNetworkSettings(await loadNetworkSettings(), config.proxy)),
    bindingSignal: config.bindingSignal,
    validateBinding: config.validateBinding,
    native,
  }
  // The standalone /proxy URL can resolve to a different provider between
  // attempts. Check the actual selection before forwarding a budgeted resend.
  const target = new URL(req.url)
  const key = target.searchParams.get(FREE_SINGLE_ATTEMPT_QUERY)
  const listener = standaloneRetryKey(target.origin)
  // Ordinary standalone callers also need the wait headers, without a send budget.
  networkSettings.standalone = !!listener
  if (listener && key) {
    const budget = listener.pending.get(key)
    if (!budget) return expiredProviderResponse()
    listener.pending.delete(key)
    const previous = listener.providerByBudget.get(budget)
    if (previous !== undefined && previous !== config.id) return expiredProviderResponse()
    listener.providerByBudget.set(budget, config.id)
    networkSettings.singleAttempt = true
    // The SDK already charged the first send. Only the same in-process
    // request can spend another attempt on a confirmed shape rejection.
    networkSettings.standaloneBudget = budget
    networkSettings.bindingSignal = config.bindingSignal ? AbortSignal.any([req.signal, config.bindingSignal]) : req.signal
  }
  const traceContext = buildProxyTraceContext(trace, config, body)
  const inboundSessionId = req.headers.get('x-claude-code-session-id')
  const scoped = body.metadata?.session_id
  let gatewaySession = inboundSessionId
  if (typeof scoped === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[45][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(scoped) &&
      typeof body.metadata?.user_id === 'string') {
    try {
      if (JSON.parse(body.metadata.user_id)?.session_id === scoped) gatewaySession = scoped
    } catch {
      gatewaySession = inboundSessionId
    }
  }
  const promptCacheKey = gatewaySession !== inboundSessionId ? gatewaySession ?? undefined : resolvePromptCacheKey(body, inboundSessionId)
  const requestOptions: RequestCompatibilityOptions = {
    requestCompatibility: config.requestCompatibility,
    budgetSource: (req.headers.get(OUTPUT_BUDGET_SOURCE_HEADER) ?? req.headers.get(LEGACY_INTERNAL_HEADERS.outputBudgetSource)) === 'default' ? 'default' : 'explicit',
  }

  // Gateways that bind the wire format to the URL path announce their exceptions
  // on the preset; a model matching no rule keeps the provider's own format.
  // Resolved per request because one provider record can serve several formats.
  const modelApiRule = resolveModelApiRule(config.modelApiFormats, body.model)
  const modelApiFormat = modelApiRule?.apiFormat
  const apiFormat: string = modelApiFormat ?? config.apiFormat
  const upstreamBaseUrl = resolveModelApiBaseUrl(baseUrl, modelApiRule)
  const upstreamHeaders = resolveUpstreamHeaders(config.upstreamHeaders, { sessionId: gatewaySession })
  const nativeCloud = apiFormat === 'gemini' || apiFormat === 'google_vertex' || apiFormat === 'bedrock_converse'
  const azure = apiFormat === 'azure_openai' ||
    ((apiFormat === 'openai_chat' || apiFormat === 'openai_responses') && URL.canParse(upstreamBaseUrl) && isAzureOpenAIEndpoint(upstreamBaseUrl))

  try {
    if (config.echoflowsihub) {
      if (config.bindingSignal?.aborted) return expiredProviderResponse()
      let route: Awaited<ReturnType<typeof echoFlowSiHubOAuthService.resolveInference>>
      try {
        route = await echoFlowSiHubOAuthService.resolveInference(config.echoflowsihub, body.model)
      } catch (error) {
        if (error instanceof EchoFlowSiHubError) {
          return error.status === 429 ? accountRateLimit(error) : siHubRouteError(error.code)
        }
        throw error
      }
      if (!route) return siHubRouteError('invalid_grant')
      const { token, format, signal } = route
      networkSettings.bindingSignal = AbortSignal.any(config.bindingSignal
        ? [req.signal, config.bindingSignal, signal] : [req.signal, signal])
      if (networkSettings.bindingSignal.aborted) return expiredProviderResponse()
      if (traceContext) traceContext.provider.format = format
      const response = format === 'anthropic'
        ? await handleAnthropicCompatible(body, baseUrl, token, 'auth_token', req.headers, isStream, networkSettings, traceContext, {}, false, 'echoflowsihub')
        : await handleOpenaiResponses(body, baseUrl, token, isStream, networkSettings, traceContext, promptCacheKey, requestOptions, {}, 'echoflowsihub')
      // A cancellation can race the gateway returning an error.
      if (response.status === 502 && networkSettings.bindingSignal.aborted) return expiredProviderResponse()
      // Only 401 retires this channel and its model listing. A model restriction
      // can also return 403. Revalidate the exact route without replaying inference.
      if ([401, 403, 409].includes(response.status)) {
        response.headers.set('x-should-retry', 'false')
        if (!networkSettings.bindingSignal.aborted) {
          await echoFlowSiHubOAuthService.status(signal, response.status).catch(() => {})
        }
      }
      return response
    }
    if (config.echoflowMainFree) {
      if (config.bindingSignal?.aborted) return expiredProviderResponse()
      if (traceContext) traceContext.provider.format = 'openai_chat'
      let resolved: Awaited<ReturnType<typeof echoFlowMainFreeService.resolveInference>>
      try {
        resolved = await echoFlowMainFreeService.resolveInference(config.echoflowMainFree, body.model)
      } catch (error) {
        if (error instanceof EchoFlowMainFreeError) return mainFreeRouteError(error)
        throw error
      }
      // The free tier answers on OpenAI Chat Completions only and is never
      // retried on a paid endpoint. `networkSettings.bindingSignal` also
      // cancels in-flight work when the provider binding is revoked.
      networkSettings.bindingSignal = config.bindingSignal ? AbortSignal.any([req.signal, config.bindingSignal]) : req.signal
      networkSettings.singleAttempt ||= key === '1' && !!config.bindingSignal &&
        !!providerId?.startsWith(FREE_BUDGET_REFERENCE) &&
        target.origin === 'http://127.0.0.1:' + ProviderService.getServerPort()
      return await handleEchoFlowMainFreeChat({
        body,
        baseUrl: resolved.baseUrl,
        apiKey: resolved.skKey,
        isStream,
        networkSettings,
        traceContext,
        requestOptions,
        upstreamHeaders: resolved.headers,
      })
    }
    if (apiFormat === 'anthropic') {
      // A process-bound Key stays on loopback even for native Messages. Ordinary
      // providers need the proxy only for redaction, model overrides or media conversion.
      const processBound = isProcessProxyReference(providerId) && config.bindingSignal !== undefined
      if (!native && !processBound && !redactionEnabled && modelApiFormat === undefined && config.supportsNestedToolResultMedia) {
        return Response.json(
          {
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: providerId
                ? `Provider "${config.id}" uses anthropic format — proxy not needed`
                : 'Active provider uses anthropic format — proxy not needed',
            },
          },
          { status: 400 },
        )
      }
      const hoistNestedMedia = shouldHoistNestedToolResultMedia({
        providerApiFormat: config.apiFormat,
        resolvedApiFormat: apiFormat,
        supportsNestedToolResultMedia: config.supportsNestedToolResultMedia,
      })
      return await handleAnthropicCompatible(body, upstreamBaseUrl, config.apiKey, config.authStrategy, req.headers, isStream, networkSettings, traceContext, upstreamHeaders, hoistNestedMedia)
    }
    if (nativeCloud || azure) {
      if (traceContext) traceContext.provider.format = apiFormat
      networkSettings.bindingSignal = config.bindingSignal ? AbortSignal.any([req.signal, config.bindingSignal]) : req.signal
      networkSettings.bindingSignal.throwIfAborted()
    }
    if (nativeCloud) {
      return await handleCloud(body, {
        base: upstreamBaseUrl, format: apiFormat, apiKey: config.apiKey, authStrategy: config.authStrategy,
        supportsNestedToolResultMedia: config.supportsNestedToolResultMedia,
        requestCompatibility: config.requestCompatibility, upstreamHeaders,
      }, networkSettings, traceContext, requestOptions.budgetSource)
    }
    if (apiFormat === 'openai_chat' || apiFormat === 'azure_openai') {
      return await handleOpenaiChat(body, upstreamBaseUrl, config.apiKey, isStream, networkSettings, traceContext,
        { ...requestOptions, forceAzure: azure }, upstreamHeaders)
    }
    if (apiFormat !== 'openai_responses') throw new RequestCompatibilityError('Unknown provider protocol')
    return await handleOpenaiResponses(body, upstreamBaseUrl, config.apiKey, isStream, networkSettings, traceContext, promptCacheKey, requestOptions, upstreamHeaders)
  } catch (err) {
    if ((config.echoflowMainFree && config.bindingSignal?.aborted) || (config.echoflowsihub && networkSettings.bindingSignal?.aborted)) {
      return expiredProviderResponse()
    }
    const failure = config.echoflowsihub
      ? cloudFailure(err, () => siHubTransportMessage)
      : (nativeCloud || azure) && cloudFailure(err, cloudErrorRedactor(config.apiKey, {}))
    if (traceContext && !wasTraceErrorRecorded(err) && !recordedTraceErrorContexts.has(traceContext)) {
      void recordProxyTrace({
        context: traceContext,
        model: body.model,
        upstreamUrl: upstreamBaseUrl,
        upstreamRequest: null,
        startedAt: new Date().toISOString(),
        startedAtMs: Date.now(),
        error: failure ? new Error(failure.body.error.message) : err,
      }).catch(() => {})
    }
    if (failure) return Response.json(failure.body, { status: failure.status, headers: networkSettings.retryHeaders })
    if (!native && !config.bindingSignal?.aborted) console.error('[Proxy] Upstream request failed:', err)
    const policyError = getOpenAIPolicyError(err)
    return Response.json(
      {
        type: 'error',
        error: policyError ? { type: 'permission_error', ...policyError } : {
          type: err instanceof RequestCompatibilityError ? 'invalid_request_error' : 'api_error',
          message: err instanceof Error ? err.message : String(err),
        },
      },
      { status: policyError ? 403 : err instanceof RequestCompatibilityError ? 400 : 502, headers: networkSettings.retryHeaders },
    )
  }
}

/**
 * Build the upstream auth headers for an anthropic-format provider, matching
 * the strategy semantics that providerRuntimeEnv normally encodes into the
 * CLI environment (see buildProviderAuthEnv). An empty key omits the auth
 * header entirely, same as the direct path where the SDK sends no
 * credential rather than an empty one.
 */
function buildAnthropicAuthHeaders(
  apiKey: string,
  authStrategy: ProviderAuthStrategy,
): Record<string, string> {
  switch (authStrategy) {
    case 'auth_token':
    case 'auth_token_empty_api_key':
      return apiKey ? { Authorization: `Bearer ${apiKey}` } : {}
    case 'dual_same_token':
      return apiKey ? { 'x-api-key': apiKey, Authorization: `Bearer ${apiKey}` } : {}
    case 'dual_dummy':
      return { 'x-api-key': 'dummy', Authorization: 'Bearer dummy' }
    case 'api_key':
    default:
      return apiKey ? { 'x-api-key': apiKey } : {}
  }
}

// Connection-management headers that must not be forwarded between hops (they
// describe the client↔proxy hop, not the proxy↔upstream hop). Per RFC 9110 the
// `Connection` header may also name additional connection-specific headers,
// which are added to the deny set dynamically.
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'proxy-connection',
])

const INTERNAL_CLIENT_HEADERS = new Set([
  OUTPUT_BUDGET_SOURCE_HEADER,
  LEGACY_INTERNAL_HEADERS.outputBudgetSource,
  USAGE_COST_CURRENCY_HEADER,
  'x-claude-code-session-id',
  'x-claude-remote-container-id',
  'x-claude-remote-session-id',
  'x-client-app',
])

function isInternalClientHeader(name: string, value: string): boolean {
  if (INTERNAL_CLIENT_HEADERS.has(name)) return true
  if (name === 'x-app') return value === 'cli'
  return name === 'user-agent' && /^claude-cli\/[^\s]+\s+\(/i.test(value)
}

function hopByHopDenySet(headers: Headers): Set<string> {
  const deny = new Set<string>(HOP_BY_HOP_HEADERS)
  const connection = headers.get('connection')
  if (connection) {
    for (const token of connection.split(',')) {
      const trimmed = token.trim().toLowerCase()
      if (trimmed) deny.add(trimmed)
    }
  }
  return deny
}

/**
 * Copy a response's entity headers minus hop-by-hop headers. The upstream's
 * `Connection`-scoped headers describe the proxy↔upstream hop and must not
 * leak into the proxy↔client hop.
 */
/**
 * Parse a `Content-Encoding` header into the codecs to unwind, in decoding
 * order. `Content-Encoding` lists encodings in application order, so decoding
 * unwinds them in reverse; `identity` is a no-op.
 */
function parseContentEncodings(contentEncoding: string | undefined): string[] {
  return (contentEncoding ?? '')
    .split(',')
    .map(encoding => encoding.trim().toLowerCase())
    .filter(encoding => encoding !== '' && encoding !== 'identity')
    .reverse()
}

/** Codecs the trace decoder can unwind. Anything else (br, zstd, stacked
 * combinations) is marked unavailable instead of decoding raw bytes as UTF-8. */
const SUPPORTED_TRACE_CODECS = new Set(['gzip', 'x-gzip', 'deflate'])

/**
 * Decode captured upstream bytes for trace storage. The passthrough keeps the
 * raw bytes (`decompress: false`) so Content-Encoding/Length stay valid for
 * the client, but the trace should store readable text — decompress a copy
 * when the upstream compressed the body.
 *
 * Unknown encodings (for example `br`) and failed decompression of a known
 * codec are both marked unavailable — trace capture must never fail the
 * request, but it must not store bytes decoded as UTF-8 either.
 */
function decodeTraceBytes(bytes: Uint8Array, contentEncoding: string | undefined): string {
  const encodings = parseContentEncodings(contentEncoding)
  // An unknown codec (br, zstd, …) or a stacked combination cannot be
  // unwound — mark the trace unavailable instead of storing compressed bytes
  // decoded as UTF-8, matching the streaming branch.
  if (encodings.some(codec => !SUPPORTED_TRACE_CODECS.has(codec))) {
    return '[trace body unavailable: unsupported content encoding]'
  }
  // Copy into an ArrayBuffer-backed view: Bun's sync decompressors require
  // Uint8Array<ArrayBuffer> (a view over a non-shared buffer).
  let data: Uint8Array<ArrayBuffer> = new Uint8Array(bytes)
  for (const encoding of encodings) {
    try {
      if (encoding === 'gzip' || encoding === 'x-gzip') {
        data = Bun.gunzipSync(data)
      } else if (encoding === 'deflate') {
        data = Bun.inflateSync(data)
      } else {
        return '[trace body unavailable: unsupported content encoding]'
      }
    } catch {
      // The header names a codec the decoder supports, but the body is not
      // valid for it (corrupt member, truncated stream). Decoding whatever
      // was unwound so far as UTF-8 would store binary garbage — mark the
      // trace unavailable instead.
      return '[trace body unavailable: decompression failed]'
    }
  }
  return new TextDecoder().decode(data)
}

function decodeTraceResponseBody(bytes: ArrayBuffer, headers: Headers | undefined): string {
  return decodeTraceBytes(new Uint8Array(bytes), headers?.get('content-encoding') ?? undefined)
}

function stripHopByHopHeaders(headers: Headers): Headers {
  const deny = hopByHopDenySet(headers)
  const stripped = new Headers()
  for (const [name, value] of headers.entries()) {
    if (!deny.has(name.toLowerCase())) stripped.set(name, value)
  }
  return stripped
}

// A channel credential belongs only to the gateway. Rebuild its errors before
// either the local SDK or the trace recorder sees gateway-supplied data.
const siHubTransportMessage = 'EchoFlow SiHub upstream request failed'
const siHubErrorTypes = new Set([
  'authentication_error', 'permission_error', 'invalid_request_error', 'not_found_error',
  'request_too_large', 'rate_limit_error', 'overloaded_error', 'api_error', 'billing_error',
  'invalid_token', 'server_error', 'insufficient_quota', 'conflict_error',
])

function siHubErrorBody(value: unknown, status: number) {
  const policy = getOpenAIPolicyError(value)
  if (policy) {
    return {
      type: 'error',
      error: { type: 'permission_error', code: policy.code, message: 'Request rejected by the upstream safety policy.' },
    }
  }
  const payload = responsesRecord(value)
  const error = responsesRecord(payload?.error) ?? payload
  const type = typeof error?.type === 'string' && siHubErrorTypes.has(error.type) ? error.type : cloudErrorType(status)
  const code = error?.code
  const keepCode = isUpstreamRequestFailure(code) || code === 'model_unavailable' || code === 'rate_limit_exceeded'
  const message = status >= 400 ? `EchoFlow SiHub returned HTTP ${status}` : siHubTransportMessage
  return { type: 'error', error: { type, ...(keepCode && { code }), message } }
}

function siHubResponseHeaders(upstream: Response, stream = false) {
  const headers = new Headers({ 'content-type': stream ? 'text/event-stream' : 'application/json' })
  for (const [name, value] of upstream.headers) {
    const limit = /^x-ratelimit-(limit|remaining|reset)(-requests|-tokens)?$/.test(name)
      || /^anthropic-ratelimit-(requests|tokens|input-tokens|output-tokens|unified)-(limit|remaining|reset)$/.test(name)
    if (!limit || value.length > 64) continue
    const duration = /^(?:\d+(?:\.\d+)?(?:ms|s|m|h))+$/i.test(value)
    const timestamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)
    if (duration || timestamp || echoFlowRetryHeader(value)) headers.set(name, value)
  }
  if (upstream.headers.get('x-should-retry') === 'false') headers.set('x-should-retry', 'false')
  setRetryAfter(headers, upstream.headers.get('retry-after'), upstream.headers.get('retry-after-ms'))
  preventEarlyRetry(headers, upstream.status)
  return headers
}

function siHubHttpError(upstream: Response, data: unknown, trace: RecordProxyTraceInput | null) {
  const body = siHubErrorBody(data, upstream.status)
  let status = upstream.ok ? 502 : upstream.status
  if (getOpenAIPolicyError(body) && ![401, 409, 429].includes(status)) status = 403
  const response = Response.json(body, { status, headers: siHubResponseHeaders(upstream) })
  if (trace) {
    recordProxyTraceInBackground({
      ...trace, responseStatus: upstream.status, upstreamResponseBody: body, responseHeaders: response.headers,
    })
  }
  return response
}

const siHubTerminalEvents = new Set([
  'error', 'response.error', 'response.failed', 'response.cancelled', 'response.incomplete', 'response.completed',
])

// Keep ordinary model output intact, even when it discusses credentials.
// Rebuild complete error frames so a split secret or nested field cannot escape.
function siHubEventStream(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let pending = ''
  function sanitize(frame: string) {
    const event = /^event:[ \t]*(\S+)[ \t]*\r?$/m.exec(frame)?.[1]
    if (event && !siHubTerminalEvents.has(event) && !frame.includes('"error"')) return frame
    const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n')
    if (!event && (!data || data.trim() === '[DONE]')) return frame
    let type = event
    let payload: Record<string, unknown> | null = null
    try {
      const envelope = responsesRecord(JSON.parse(data))
      if (!type && typeof envelope?.type === 'string') type = envelope.type
      payload = responsesRecord(envelope?.response) ?? envelope
      if (!payload?.error && (!type || !siHubTerminalEvents.has(type))) return frame
      if (type === 'response.incomplete' || type === 'response.completed') {
        // Only a valid completion or output limit can keep its payload. Other
        // terminal reasons are untrusted text in the converted error message.
        responsesTerminalStop(payload, type)
        return frame
      }
    } catch {
      // Return the structured failure below, including for malformed frames.
    }
    const failure = siHubErrorBody(payload, 200)
    if (type === 'response.failed' || type === 'response.cancelled') {
      const response = { status: type.slice('response.'.length), error: failure.error }
      return 'event: ' + type + '\ndata: ' + JSON.stringify({ type, response })
    }
    return 'event: error\ndata: ' + JSON.stringify(failure)
  }
  return stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const frames = (pending + decoder.decode(chunk, { stream: true })).split(/\r?\n\r?\n/)
      pending = frames.pop()!
      for (const frame of frames) controller.enqueue(encoder.encode(sanitize(frame) + '\n\n'))
    },
    flush(controller) {
      pending += decoder.decode()
      if (pending) controller.enqueue(encoder.encode(sanitize(pending)))
    },
  }))
}

/**
 * Forward an Anthropic Messages request to an anthropic-format upstream after
 * lifting media out of nested tool results (provider opted out of nested media).
 * Ordinary providers pass through entity bytes and protocol headers. SiHub
 * exposes only public error fields and validated rate-limit metadata.
 */
async function handleAnthropicCompatible(
  body: AnthropicRequest,
  baseUrl: string,
  apiKey: string,
  authStrategy: ProviderAuthStrategy,
  incomingHeaders: Headers,
  isStream: boolean,
  networkSettings: ProxyNetworkSettings,
  traceContext: ProxyTraceContext | null,
  upstreamHeaders: Record<string, string> = {},
  hoistNestedMedia = true,
  source?: 'echoflowsihub',
): Promise<Response> {
  const siHub = source === 'echoflowsihub'
  // The media hoist is a compatibility rewrite for endpoints that drop media
  // nested in tool_result. A native Messages endpoint accepts it unchanged, so it
  // only runs when the provider actually asked for it.
  let transformed = hoistNestedMedia ? hoistToolResultMediaForCompatibility(body) : body
  const url = `${normalizeAnthropicBaseUrl(baseUrl)}/v1/messages`
  const proxyOptions = getNetworkProxyFetchOptions(networkSettings, url)

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...buildAnthropicAuthHeaders(apiKey, authStrategy),
  }
  // Preserve protocol and custom headers from the incoming request
  // (anthropic-version is required; anthropic-beta and custom headers such as
  // those injected via ANTHROPIC_CUSTOM_HEADERS carry real semantics for the
  // upstream endpoint). Hop-by-hop and auth headers are not forwarded.
  const deny = hopByHopDenySet(incomingHeaders)
  for (const [name, value] of incomingHeaders.entries()) {
    const lower = name.toLowerCase()
    if (deny.has(lower) || isInternalClientHeader(lower, value)) continue
    // The local proxy's authority must not replace the upstream host.
    if (lower === 'host' || lower === 'content-type' || lower === 'content-length') continue
    if (lower === 'x-api-key' || lower === 'authorization') continue
    if (value) headers[name] = value
  }
  // Preset-declared headers go last so they win over the pass-through above —
  // notably the session id, which is internal-client-filtered on the way in and
  // would otherwise never reach a gateway that requires it. The resolver drops
  // anything that would shadow the request framing or its credential.
  applyUpstreamHeaders(headers, upstreamHeaders)

  const traceHeaders = Object.fromEntries(
    Object.entries(headers).map(([name, value]) => {
      const lower = name.toLowerCase()
      return [
        name,
        lower === 'content-type' || lower === 'anthropic-version' || lower === 'anthropic-beta'
          ? value
          : '[redacted]',
      ]
    }),
  )

  const startedAtMs = Date.now()
  const startedAt = new Date(startedAtMs).toISOString()
  const traceCallId = traceContext
    ? startProxyTraceCall({
        context: traceContext,
        model: body.model,
        upstreamUrl: url,
        upstreamRequest: transformed,
        requestHeaders: traceHeaders,
        startedAt,
      })
    : undefined

  // Close the pending trace started above when the upstream call fails, so the
  // caller's unified error handling does not record a second trace for the
  // same request.
  const recordTraceError = (err: unknown): void => {
    if (!traceContext) return
    recordProxyTraceInBackground({
      callId: traceCallId,
      context: traceContext,
      model: body.model,
      upstreamUrl: url,
      upstreamRequest: transformed,
      requestHeaders: traceHeaders,
      startedAt,
      startedAtMs,
      error: siHub ? new Error(siHubTransportMessage) : err,
    })
    markTraceErrorRecorded(err)
    recordedTraceErrorContexts.add(traceContext)
  }

  let upstream: Response
  try {
    const initialRequest = transformed
    const serialized = JSON.stringify(initialRequest)
    upstream = await fetchUpstreamWithTimeout(url, {
      method: 'POST',
      headers,
      body: serialized,
      // Native routes filter decoded text and build fresh headers. A regular
      // proxy must keep raw bytes consistent with Content-Encoding/Length.
      decompress: Boolean(networkSettings.native || siHub),
      redirect: siHub ? 'error' : undefined,
      ...proxyOptions,
    }, networkSettings, isStream, (sentBody, sentHeaders) => {
      // Recovery can restore inline media after a file reference fails.
      transformed = sentBody === serialized ? initialRequest : JSON.parse(sentBody)
      const beta = sentHeaders.get('anthropic-beta')
      if (beta) traceHeaders['anthropic-beta'] = beta
      else delete traceHeaders['anthropic-beta']
    })
  } catch (err) {
    recordTraceError(err)
    if (siHub) throw err
    if (!networkSettings.native && !networkSettings.bindingSignal?.aborted) console.error('[Proxy] Upstream anthropic request failed:', err)
    return Response.json(
      {
        type: 'error',
        error: {
          type: 'api_error',
          message: err instanceof Error ? err.message : String(err),
        },
      },
      { status: 502 },
    )
  }

  try {
    if (siHub && !upstream.ok) {
      return siHubHttpError(upstream, await upstream.json().catch(() => null), traceContext && {
        callId: traceCallId, context: traceContext, model: body.model, upstreamUrl: url,
        upstreamRequest: transformed, requestHeaders: traceHeaders, startedAt, startedAtMs,
      })
    }
    // The local client sees a loopback URL. Only this proxy can assert the
    // original endpoint's unit, including when upstream redirects the request.
    const responseHeaders = siHub ? siHubResponseHeaders(upstream, isStream) : stripHopByHopHeaders(upstream.headers)
    const traceResponseHeaders = siHub ? responseHeaders : upstream.headers
    responseHeaders.delete(USAGE_COST_CURRENCY_HEADER)
    if (!upstream.ok) {
      preventEarlyRetry(responseHeaders, upstream.status, networkSettings)
      // Pass the upstream error body and headers through unchanged so the SDK
      // keeps error classification (authentication_error, rate_limit_error, …),
      // request_id, and retry-after semantics. A body read failure here closes
      // the pending trace and surfaces to the caller's unified error handling
      // (structured 502) like any other upstream failure.
      const errBody = await upstream.arrayBuffer()
      if (traceContext) {
        recordProxyTraceInBackground({
          callId: traceCallId,
          context: traceContext,
          model: body.model,
          upstreamUrl: url,
          upstreamRequest: transformed,
          requestHeaders: traceHeaders,
          startedAt,
          startedAtMs,
          responseStatus: upstream.status,
          upstreamResponseBody: decodeTraceResponseBody(errBody, upstream.headers),
          responseHeaders: upstream.headers,
        })
      }
      return new Response(errBody, {
        status: upstream.status,
        headers: responseHeaders,
      })
    }

    const costCurrency = usageCostCurrency(upstream.url || url)
    if (costCurrency) responseHeaders.set(USAGE_COST_CURRENCY_HEADER, costCurrency)
    if (isStream) {
      if (!upstream.body) {
        if (traceContext) {
          recordProxyTraceInBackground({
            callId: traceCallId,
            context: traceContext,
            model: body.model,
            upstreamUrl: url,
            upstreamRequest: transformed,
            requestHeaders: traceHeaders,
            startedAt,
            startedAtMs,
            error: new Error('Upstream returned no body for stream'),
          })
        }
        return missingStreamResponse(networkSettings.retryHeaders)
      }
      // Keep SSE framing headers while passing through request/rate-limit
      // metadata from the upstream (request_id, ratelimit-*, custom headers).
      responseHeaders.set('Content-Type', 'text/event-stream')
      responseHeaders.set('Cache-Control', 'no-cache')
      responseHeaders.set('Connection', 'keep-alive')
      const stream = withStreamIdleTimeout(upstream.body, networkSettings.aiRequestTimeoutMs)
      const anthropicStream = siHub ? siHubEventStream(stream) : stream
      const tracedStream = traceContext
        ? captureTraceStream(anthropicStream, async (bodySnapshot, error, protocolTraceEnd) => {
            await recordProxyTrace({
              callId: traceCallId,
              context: traceContext,
              model: body.model,
              upstreamUrl: url,
              upstreamRequest: transformed,
              requestHeaders: traceHeaders,
              startedAt,
              startedAtMs,
              responseStatus: 200,
              responseBodySnapshot: bodySnapshot,
              protocolTraceEnd,
              responseHeaders: traceResponseHeaders,
              ...(error ? { error: siHub ? new Error(siHubTransportMessage) : error } : {}),
            })
          }, traceResponseHeaders.get('content-encoding') ?? undefined)
        : anthropicStream
      return new Response(tracedStream, {
        status: 200,
        headers: responseHeaders,
      })
    }

    // Byte-for-byte passthrough: re-serializing the body would invalidate
    // Content-Length/ETag entity headers from the upstream.
    let responseBody = await upstream.arrayBuffer()
    if (siHub) {
      const payload = JSON.parse(new TextDecoder().decode(responseBody))
      if (payload?.type === 'error' || payload?.error) {
        responseBody = new TextEncoder().encode(JSON.stringify(siHubErrorBody(payload, upstream.status))).buffer
      }
    }
    if (traceContext) {
      recordProxyTraceInBackground({
        callId: traceCallId,
        context: traceContext,
        model: body.model,
        upstreamUrl: url,
        upstreamRequest: transformed,
        requestHeaders: traceHeaders,
        startedAt,
        startedAtMs,
        responseStatus: upstream.status,
        upstreamResponseBody: decodeTraceResponseBody(responseBody, traceResponseHeaders),
        responseHeaders: traceResponseHeaders,
      })
    }
    return new Response(responseBody, {
      status: upstream.status,
      headers: responseHeaders,
    })
  } catch (err) {
    // A body read failure closes the pending trace with the original call id
    // (so no trace stays pending and no second trace is created), then
    // rethrows so the caller returns the same structured 502 as any other
    // upstream failure.
    recordTraceError(err)
    throw err
  }
}

function parseOpenAIPolicyError(text: string) {
  try {
    return getOpenAIPolicyError(JSON.parse(text))
  } catch {
    // Unstructured upstream failures keep their existing error classification.
    return null
  }
}

function setRetryAfter(headers: Headers, retryAfter?: string | null, retryAfterMs?: string | null) {
  const wait = echoFlowRetryHeader(retryAfter, true)
  const millis = echoFlowRetryHeader(retryAfterMs)
  if (wait) headers.set('retry-after', wait)
  if (millis) headers.set('retry-after-ms', millis)
}

const LEGACY_LONG_WAIT_MS = 60_000

function preventEarlyRetry(headers: Headers, status: number, settings?: ProxyNetworkSettings) {
  if (settings?.freeRelay || headers.get('x-should-retry') === 'false') return
  const wait = headers.get('retry-after')
  const millis = headers.get('retry-after-ms')
  if (!wait && !millis) return

  // Older desktop clients and unbudgeted account bindings only understand
  // integer seconds on a 429. Keep their existing stop rule.
  if (status === 429 && !settings?.singleAttempt && (!settings?.standalone || settings.validateBinding)) {
    const seconds = Number(wait)
    if (!wait || !Number.isInteger(seconds) || seconds * 1000 < Number(millis) || seconds * 1000 > MAX_RETRY_TIMER_MS) {
      headers.set('x-should-retry', 'false')
      return
    }
  }

  if (!settings || settings.retryAfterMs === undefined) return
  if (status < 500 && status !== 408 && status !== 409 && status !== 429) return
  const delay = settings.retryAfterMs
  if (delay > MAX_RETRY_TIMER_MS) {
    headers.set('x-should-retry', 'false')
    return
  }
  // The SDK prefers milliseconds when both headers are present.
  if (millis && Number(millis) < delay) {
    headers.set('retry-after-ms', String(Math.ceil(delay)))
  }
  // Desktop retries read only integer seconds, including a 502 from a
  // failed conversion. Round up only when the resulting timer is safe.
  if (!settings.standalone && status !== 429 && (settings.validateBinding || delay >= LEGACY_LONG_WAIT_MS)) {
    const seconds = Math.ceil(delay / 1000)
    if (seconds * 1000 > MAX_RETRY_TIMER_MS) headers.set('x-should-retry', 'false')
    else headers.set('retry-after', String(seconds))
  }
}

// Forward only retry metadata. A positive directive must not turn a rejected
// request shape into a blind SDK replay of the same body.
function proxyRetryHeaders(upstream: Response, settings: ProxyNetworkSettings, now: number): Headers | undefined {
  const { status } = upstream
  const { retryAfterMs, freeRelay, standalone, singleAttempt, validateBinding } = settings
  const stop = upstream.headers.get('x-should-retry') === 'false' ||
    ((status === 400 || status === 422) && retryAfterMs !== undefined)
  const seconds = upstream.headers.get('retry-after')
  const millis = upstream.headers.get('retry-after-ms')
  if (!stop && !freeRelay && !seconds && !millis) return undefined

  const headers = new Headers()
  setRetryAfter(headers, seconds, millis)
  // Only the free relay can schedule from the private, unfiltered wait.
  // Compare HTTP dates at the same instant on both sides of the allowlist.
  const filtered = (seconds && !headers.has('retry-after')) || (millis && !headers.has('retry-after-ms'))
  if (stop || (filtered && (!freeRelay || singleAttempt) && retryAfterMs !== undefined &&
      (echoFlowMainFreeRetryAfterMs(headers, now) ?? 0) < retryAfterMs)) {
    headers.set('x-should-retry', 'false')
    return headers
  }

  // Keep the saved-provider route's short 5xx response shape. Bound
  // processes and registered listeners also need shorter waits.
  const mayFallBack = upstream.ok || status === 404 || status === 429
  if (!mayFallBack && !freeRelay && !standalone && !validateBinding &&
      (retryAfterMs ?? 0) < LEGACY_LONG_WAIT_MS) return undefined
  preventEarlyRetry(headers, upstream.ok ? 502 : status, settings)
  return headers
}

function missingStreamResponse(headers = new Headers(), stop = false): Response {
  if (stop) headers.set('x-should-retry', 'false')
  return Response.json(
    { type: 'error', error: { type: 'api_error', message: 'Upstream returned no body for stream' } },
    { status: 502, headers },
  )
}

function proxyStreamHeaders(retryHeaders?: Headers): Headers {
  const headers = new Headers(retryHeaders)
  headers.set('Content-Type', 'text/event-stream')
  headers.set('Cache-Control', 'no-cache')
  headers.set('Connection', 'keep-alive')
  return headers
}

type FreeTierAttempt = {
  failure?: EchoFlowMainFreeFailure
  takeCompatibilityRetry: () => boolean
}

async function handleOpenaiChat(
  body: AnthropicRequest,
  baseUrl: string,
  apiKey: string,
  isStream: boolean,
  networkSettings: ProxyNetworkSettings,
  traceContext: ProxyTraceContext | null,
  requestOptions: RequestCompatibilityOptions & { forceAzure?: boolean; freeTier?: FreeTierAttempt } = {},
  upstreamHeaders: Record<string, string> = {},
  imageContentModeOverride?: OpenAIChatImageContentMode,
  rejectedReasoningFields: ReadonlySet<OpenAIChatReasoningField> = new Set(),
): Promise<Response> {
  const knownDeepSeekHost = shouldUseDeepSeekReasoningCompat(baseUrl)
  const reasoningProfile = resolveModelReasoningProfile(body.model, 'openai_chat')
  const { url, auth, azure } = openaiTarget(baseUrl, body.model, apiKey, 'chat/completions', requestOptions.forceAzure)
  const imageContentMode = imageContentModeOverride ?? getOpenAIChatImageContentMode(url, body.model)
  const unsupportedReasoningFields = new Set([
    ...getOpenAIChatUnsupportedReasoningFields(url, body.model),
    ...rejectedReasoningFields,
  ])
  let transformed = anthropicToOpenaiChat(body, {
    ...requestOptions,
    roundTripReasoningContent: knownDeepSeekHost || reasoningProfile?.family === 'deepseek-v4',
    passThinkingToggle: knownDeepSeekHost && !unsupportedReasoningFields.has('thinking'),
    passReasoningEffort: !unsupportedReasoningFields.has('reasoning_effort'),
    imageContentMode,
  })
  if (traceContext) {
    traceContext.protocolTrace = new ProtocolTraceObserver('openai_chat', transformed,
      resolveRequestCompatibility(body, { ...requestOptions, protocol: 'openai_chat' }).outputBudget)
  }
  // Preset-declared headers first: `Authorization` is applied last so a preset can
  // never shadow the credential, and the resolver already drops framing headers.
  const upstreamRequestHeaders: Record<string, string> = {}
  applyUpstreamHeaders(upstreamRequestHeaders, upstreamHeaders)
  upstreamRequestHeaders['Content-Type'] = 'application/json'
  Object.assign(upstreamRequestHeaders, auth)
  const proxyOptions = getNetworkProxyFetchOptions(networkSettings, url)
  const startedAtMs = Date.now()
  const startedAt = new Date(startedAtMs).toISOString()
  const traceCallId = traceContext
    ? startProxyTraceCall({
        context: traceContext,
        model: body.model,
        upstreamUrl: url,
        upstreamRequest: transformed,
        requestHeaders: upstreamRequestHeaders,
        startedAt,
      })
    : undefined

  let upstream: Response
  try {
    const initialRequest = transformed
    const serialized = JSON.stringify(initialRequest)
    upstream = await fetchUpstreamWithTimeout(url, {
      method: 'POST',
      headers: upstreamRequestHeaders,
      body: serialized,
      ...((azure || requestOptions.freeTier) && { redirect: 'error' as const }),
      ...proxyOptions,
    }, networkSettings, isStream, sentBody => {
      transformed = sentBody === serialized ? initialRequest : JSON.parse(sentBody)
    })
  } catch (err) {
    if (traceContext) {
      recordProxyTraceInBackground({
        callId: traceCallId,
        context: traceContext,
        model: body.model,
        upstreamUrl: url,
        upstreamRequest: transformed,
        requestHeaders: upstreamRequestHeaders,
        startedAt,
        startedAtMs,
        error: err,
      })
      markTraceErrorRecorded(err)
    }
    throw err
  }

  // A successful handshake may still carry a terminal error in JSON or SSE.
  const { retryAfterMs, retryHeaders } = networkSettings
  if (!upstream.ok) {
    const detail = await upstream.text().catch(() => '')
    const errText = azure ? cloudErrorRedactor(apiKey, auth)(detail) : detail
    const policyError = parseOpenAIPolicyError(errText)
    const takeRetry = () => {
      if (policyError || retryHeaders?.get('x-should-retry') === 'false' || retryAfterMs !== undefined) return false
      if (!networkSettings.singleAttempt) return requestOptions.freeTier?.takeCompatibilityRetry() ?? true
      const budget = networkSettings.standaloneBudget
      if (requestOptions.freeTier || azure || !budget || budget.remaining <= 0 || networkSettings.bindingSignal?.aborted) return false
      budget.remaining--
      return true
    }
    if (imageContentMode === 'vision' && isOpenAIChatImageRejection(upstream.status, errText, transformed) && takeRetry()) {
      // The upstream refused the request before generating anything, so the
      // client has seen no output and resending is safe. The model is only
      // remembered once the same request succeeds without images, so an
      // unrelated failure of the resend cannot disable images for good.
      if (traceContext) {
        recordProxyTraceInBackground({
          context: traceContext,
          callId: traceCallId,
          model: body.model,
          upstreamUrl: url,
          upstreamRequest: transformed,
          requestHeaders: upstreamRequestHeaders,
          startedAt,
          startedAtMs,
          responseStatus: upstream.status,
          upstreamResponseBody: errText,
          responseHeaders: upstream.headers,
        })
      }
      const resent = await handleOpenaiChat(
        body, baseUrl, apiKey, isStream, networkSettings, traceContext, requestOptions, upstreamHeaders, 'text_only',
        unsupportedReasoningFields,
      )
      if (resent.ok) {
        rememberOpenAIChatTextOnlyModel(url, body.model)
        void diagnosticsService.recordEvent({
          type: 'openai_chat_image_input_disabled',
          severity: 'info',
          summary: `Upstream rejected image input for ${body.model}; images are omitted for this model for 30 minutes`,
          details: { model: body.model, upstreamUrl: url, httpStatus: upstream.status, upstreamError: errText.slice(0, 500) },
        })
      }
      return resent
    }
    const rejectedField = findOpenAIChatReasoningFieldRejection(upstream.status, errText, transformed)
    if (rejectedField && !unsupportedReasoningFields.has(rejectedField) && takeRetry()) {
      // Same contract as the image fallback: the upstream refused the request
      // before generating anything, and the field is only remembered once the
      // resend without it succeeds.
      if (traceContext) {
        recordProxyTraceInBackground({
          context: traceContext,
          callId: traceCallId,
          model: body.model,
          upstreamUrl: url,
          upstreamRequest: transformed,
          requestHeaders: upstreamRequestHeaders,
          startedAt,
          startedAtMs,
          responseStatus: upstream.status,
          upstreamResponseBody: errText,
          responseHeaders: upstream.headers,
        })
      }
      const resent = await handleOpenaiChat(
        body, baseUrl, apiKey, isStream, networkSettings, traceContext, requestOptions, upstreamHeaders,
        imageContentMode, new Set([...unsupportedReasoningFields, rejectedField]),
      )
      if (resent.ok) {
        rememberOpenAIChatUnsupportedReasoningField(url, body.model, rejectedField)
        void diagnosticsService.recordEvent({
          type: 'openai_chat_reasoning_field_disabled',
          severity: 'info',
          summary: `Upstream rejected ${rejectedField} for ${body.model}; it is omitted for this model for 30 minutes`,
          details: { model: body.model, field: rejectedField, upstreamUrl: url, httpStatus: upstream.status, upstreamError: errText.slice(0, 500) },
        })
      }
      return resent
    }
    if (requestOptions.freeTier) {
      // The public message below may truncate a trailing quota code.
      requestOptions.freeTier.failure = classifyEchoFlowMainFreeHttpFailure(policyError ? 403 : upstream.status, errText)
    }
    const errorBody = {
      type: 'error',
      error: policyError ? { type: 'permission_error', ...policyError } : {
        type: azure ? cloudErrorType(upstream.status) : 'api_error',
        message: `Upstream returned HTTP ${upstream.status}: ${errText.slice(0, 500)}`,
      },
    }
    if (traceContext) {
      recordProxyTraceInBackground({
        context: traceContext,
        callId: traceCallId,
        model: body.model,
        upstreamUrl: url,
        upstreamRequest: transformed,
        requestHeaders: upstreamRequestHeaders,
        startedAt,
        startedAtMs,
        responseStatus: upstream.status,
        upstreamResponseBody: errText,
        anthropicResponseBody: errorBody,
        responseHeaders: upstream.headers,
      })
    }
    return Response.json(
      errorBody,
      { status: policyError ? 403 : upstream.status, headers: retryHeaders },
    )
  }

  const costCurrency = usageCostCurrency(upstream.url || url)
  if (isStream) {
    if (!upstream.body) {
      if (traceContext) {
        recordProxyTraceInBackground({
          callId: traceCallId,
          context: traceContext,
          model: body.model,
          upstreamUrl: url,
          upstreamRequest: transformed,
          requestHeaders: upstreamRequestHeaders,
          startedAt,
          startedAtMs,
          error: new Error('Upstream returned no body for stream'),
        })
      }
      return missingStreamResponse(retryHeaders, networkSettings.singleAttempt)
    }
    const upstreamBody = withStreamIdleTimeout(upstream.body, networkSettings.aiRequestTimeoutMs)
    const observedBody = traceContext?.protocolTrace
      ? observeProtocolStream(upstreamBody, traceContext.protocolTrace) : upstreamBody
    const converted = openaiChatStreamToAnthropic(observedBody, body.model, costCurrency)
    const anthropicStream = azure ? redactCloudStreamErrors(converted, cloudErrorRedactor(apiKey, auth)) : converted
    const tracedStream = traceContext
      ? captureTraceStream(anthropicStream, async (bodySnapshot, error, protocolTraceEnd) => {
          await recordProxyTrace({
            callId: traceCallId,
            context: traceContext,
            model: body.model,
            upstreamUrl: url,
            upstreamRequest: transformed,
            requestHeaders: upstreamRequestHeaders,
            startedAt,
            startedAtMs,
            responseStatus: 200,
            responseBodySnapshot: bodySnapshot,
            protocolTraceEnd,
            responseHeaders: upstream.headers,
            ...(error ? { error } : {}),
          })
        })
      : anthropicStream
    return new Response(tracedStream, {
      status: 200,
      headers: proxyStreamHeaders(retryHeaders),
    })
  }

  // Non-streaming
  const responseBody = await upstream.json()
  const policyError = getOpenAIPolicyError(responseBody)
  if (requestOptions.freeTier && responseBody?.error?.code === 'insufficient_quota') {
    retryHeaders?.set('x-should-retry', 'false')
  }
  const anthropicResponse = policyError
    ? { type: 'error', error: { type: 'permission_error', ...policyError } }
    : openaiChatToAnthropic(responseBody, body.model, costCurrency)
  if (traceContext) {
    recordProxyTraceInBackground({
      callId: traceCallId,
      context: traceContext,
      model: body.model,
      upstreamUrl: url,
      upstreamRequest: transformed,
      requestHeaders: upstreamRequestHeaders,
      startedAt,
      startedAtMs,
      responseStatus: 200,
      upstreamResponseBody: responseBody,
      anthropicResponseBody: anthropicResponse,
      responseHeaders: upstream.headers,
    })
  }
  return Response.json(anthropicResponse, { status: policyError ? 403 : 200 })
}

type EchoFlowMainFreeChatInput = {
  body: AnthropicRequest
  baseUrl: string
  apiKey: string
  isStream: boolean
  networkSettings: ProxyNetworkSettings
  traceContext: ProxyTraceContext | null
  requestOptions: RequestCompatibilityOptions
  upstreamHeaders: Record<string, string>
}

/**
 * Run one free-tier inference with the station's own recovery budget.
 *
 * Every attempt targets the same free endpoint: a transient relay failure is
 * replayed there, never moved to a paid route. A streaming attempt is held
 * back until its first visible output, so a failure before that point can be
 * replayed without the caller seeing anything twice, and a failure after it
 * is never replayed at all.
 */
async function handleEchoFlowMainFreeChat(input: EchoFlowMainFreeChatInput): Promise<Response> {
  const signal = input.networkSettings.bindingSignal
  // Streaming relays are watched for a 90s idle gap between frames, so a
  // stalled stream reaches the retry policy while the user is still watching.
  // Non-streaming calls keep the user's own budget because a slow completed
  // answer is still a single body, not a stalled stream.
  const settings: ProxyNetworkSettings = {
    ...input.networkSettings,
    freeRelay: true,
    ...(input.isStream && { aiRequestTimeoutMs: ECHOFLOW_MAIN_FREE_STREAM_IDLE_TIMEOUT_MS }),
  }
  const policy = { ...ECHOFLOW_MAIN_FREE_RETRY_POLICY }
  if (settings.singleAttempt) policy.maxRetries = 0
  let lastHttpFailure: Response | undefined
  let lastHeaders: Headers | undefined
  try {
    return await runEchoFlowMainFreeWithRetry<Response>({
      signal,
      policy,
      onRetry: ({ retry, delayMs, failure }) => {
        void diagnosticsService.recordEvent({
          type: 'echoflow_main_free_retry',
          severity: 'warn',
          summary: `Retrying the free-tier request after ${failure.code} (attempt ${retry})`,
          details: { retry, delayMs, code: failure.code, status: failure.status },
        })
      },
      attempt: async (retry): Promise<EchoFlowMainFreeAttemptResult<Response>> => {
        const freeTier: FreeTierAttempt = {
          // Each compatibility resend spends one of this request's relay retries.
          takeCompatibilityRetry() {
            if (retry >= policy.maxRetries) return false
            policy.maxRetries--
            return true
          },
        }
        const failed = (failure: EchoFlowMainFreeFailure): EchoFlowMainFreeAttemptResult<Response> => {
          lastHeaders = settings.retryHeaders
          return {
            outcome: 'failure',
            failure: {
              ...failure,
              retryForbidden: lastHeaders?.get('x-should-retry') === 'false',
              retryAfterMs: settings.retryAfterMs,
            },
            outputStarted: false,
          }
        }
        let response: Response
        try {
          response = await handleOpenaiChat(
            input.body, input.baseUrl, input.apiKey, input.isStream, settings,
            input.traceContext, { ...input.requestOptions, freeTier }, input.upstreamHeaders,
          )
        } catch (error) {
          // A throw here happened before any body reached the caller: the
          // connection failed, or the completed response could not be
          // converted. Both are replayable while the free endpoint is the
          // only one this path ever targets.
          if (signal?.aborted) throw error
          const message = error instanceof Error ? error.message : String(error)
          return failed({ code: classifyEchoFlowMainFreeFailure(message), message: message.slice(0, 500) })
        }
        if (!response.ok) {
          // Return the HTTP error itself before scheduling a relay retry.
          if (response.headers.get('x-should-retry') === 'false') return { outcome: 'success', value: response }
          lastHttpFailure = response
          return failed(freeTier.failure ?? classifyEchoFlowMainFreeHttpFailure(
            response.status, await response.clone().text().catch(() => ''),
          ))
        }
        lastHttpFailure = undefined
        if (!input.isStream || !response.body) {
          // A completed answer with zero content blocks is the station's
          // EMPTY_RESPONSE, which it retries on the free route like a relay
          // hiccup rather than handing the user an empty turn.
          const completed = await response.clone().json().catch(() => null) as { content?: Array<{ type?: string; text?: string }>; stop_reason?: string } | null
          const blocks = completed?.content
          const hasVisibleBlock = Array.isArray(blocks) && blocks.some(
            block => block.type !== 'text' || (typeof block.text === 'string' && block.text.trim() !== ''),
          )
          if (completed && completed.stop_reason === 'end_turn' && Array.isArray(blocks) && !hasVisibleBlock) {
            return failed({ code: 'EMPTY_RESPONSE', message: `model "${input.body.model}" returned a completed response with no content` })
          }
          return { outcome: 'success', value: response }
        }
        const peeked = await peekEchoFlowMainFreeStream(response.body, signal)
        if (peeked.outcome === 'failure') {
          return failed(peeked.failure)
        }
        // The relay releases a stream only after seeing output. A later
        // disconnect cannot safely start another budgeted request.
        if (settings.singleAttempt || settings.retryHeaders?.get('x-should-retry') === 'false') {
          response.headers.set('x-should-retry', 'false')
        }
        return {
          outcome: 'success',
          value: new Response(peeked.body, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          }),
        }
      },
    })
  } catch (error) {
    // A cancelled turn (caller disconnect or binding revocation) must never be
    // turned into an upstream failure response.
    if (signal?.aborted) throw error
    if (error instanceof RequestCompatibilityError) {
      return Response.json(
        { type: 'error', error: { type: 'invalid_request_error', message: error.message } },
        { status: 400 },
      )
    }
    const policyError = getOpenAIPolicyError(error)
    if (policyError) {
      return Response.json(
        { type: 'error', error: { type: 'permission_error', ...policyError } },
        { status: 403 },
      )
    }
    const failure = (error as { failure?: EchoFlowMainFreeFailure } | null)?.failure
    if (lastHttpFailure && failure?.status && lastHttpFailure.status === failure.status) {
      // Only the caller with its own budget can retry a transient HTTP failure.
      if (!settings.singleAttempt || echoFlowMainFreeRetryDelayMs(failure, 1) === undefined) {
        lastHttpFailure.headers.set('x-should-retry', 'false')
      }
      return lastHttpFailure
    }
    const headers = lastHeaders ?? new Headers()
    headers.set('x-should-retry', 'false')
    if (failure?.status && failure.status >= 400 && failure.status < 600) {
      return Response.json(
        { type: 'error', error: { type: 'api_error', message: `Upstream returned HTTP ${failure.status}: ${failure.message ?? ''}` } },
        { status: failure.status, headers },
      )
    }
    return Response.json(
      {
        type: 'error',
        error: {
          type: 'api_error',
          message: error instanceof Error ? error.message : String(error),
        },
      },
      { status: 502, headers },
    )
  }
}

function shouldUseDeepSeekReasoningCompat(baseUrl: string): boolean {
  return (
    /(^|[./-])deepseek([./-]|$)/i.test(baseUrl) ||
    /(^|[./-])opencode\.ai([:/]|$)/i.test(baseUrl)
  )
}

async function handleOpenaiResponses(
  body: AnthropicRequest,
  baseUrl: string,
  apiKey: string,
  isStream: boolean,
  networkSettings: ProxyNetworkSettings,
  traceContext: ProxyTraceContext | null,
  promptCacheKey?: string,
  requestOptions: RequestCompatibilityOptions = {},
  upstreamHeaders: Record<string, string> = {},
  source?: 'echoflowsihub',
): Promise<Response> {
  let transformed = anthropicToOpenaiResponses(body, { ...requestOptions, cacheKey: promptCacheKey })
  if (traceContext) {
    traceContext.protocolTrace = new ProtocolTraceObserver('openai_responses', transformed,
      resolveRequestCompatibility(body, { ...requestOptions, protocol: 'openai_responses' }).outputBudget)
  }
  const { url, auth, azure } = openaiTarget(baseUrl, body.model, apiKey, 'responses')
  // Preset-declared headers first: `Authorization` is applied last so a preset can
  // never shadow the credential, and the resolver already drops framing headers.
  const upstreamRequestHeaders: Record<string, string> = {}
  applyUpstreamHeaders(upstreamRequestHeaders, upstreamHeaders)
  upstreamRequestHeaders['Content-Type'] = 'application/json'
  Object.assign(upstreamRequestHeaders, auth)
  const siHub = source === 'echoflowsihub'
  const traceHeaders = siHub ? { 'Content-Type': 'application/json' } : upstreamRequestHeaders
  const proxyOptions = getNetworkProxyFetchOptions(networkSettings, url)
  const startedAtMs = Date.now()
  const startedAt = new Date(startedAtMs).toISOString()
  const traceCallId = traceContext
    ? startProxyTraceCall({
        context: traceContext,
        model: body.model,
        upstreamUrl: url,
        upstreamRequest: transformed,
        requestHeaders: traceHeaders,
        startedAt,
      })
    : undefined

  let upstream: Response
  try {
    const initialRequest = transformed
    const serialized = JSON.stringify(initialRequest)
    upstream = await fetchUpstreamWithTimeout(url, {
      method: 'POST',
      headers: upstreamRequestHeaders,
      body: serialized,
      redirect: azure || siHub ? 'error' : undefined,
      ...proxyOptions,
    }, networkSettings, isStream, sentBody => {
      transformed = sentBody === serialized ? initialRequest : JSON.parse(sentBody)
    })
  } catch (err) {
    if (traceContext) {
      recordProxyTraceInBackground({
        callId: traceCallId,
        context: traceContext,
        model: body.model,
        upstreamUrl: url,
        upstreamRequest: transformed,
        requestHeaders: traceHeaders,
        startedAt,
        startedAtMs,
        error: siHub ? new Error(siHubTransportMessage) : err,
      })
      markTraceErrorRecorded(err)
    }
    throw err
  }

  const siHubTrace = siHub && traceContext ? {
    callId: traceCallId, context: traceContext, model: body.model, upstreamUrl: url,
    upstreamRequest: transformed, requestHeaders: traceHeaders, startedAt, startedAtMs,
  } : null
  if (!upstream.ok) {
    if (siHub) return siHubHttpError(upstream, await upstream.json().catch(() => null), siHubTrace)
    const detail = await upstream.text().catch(() => '')
    const errText = azure ? cloudErrorRedactor(apiKey, auth)(detail) : detail
    const policyError = parseOpenAIPolicyError(errText)
    const errorBody = {
      type: 'error',
      error: policyError ? { type: 'permission_error', ...policyError } : {
        type: azure ? cloudErrorType(upstream.status) : 'api_error',
        message: `Upstream returned HTTP ${upstream.status}: ${errText.slice(0, 500)}`,
      },
    }
    if (traceContext) {
      recordProxyTraceInBackground({
        context: traceContext,
        callId: traceCallId,
        model: body.model,
        upstreamUrl: url,
        upstreamRequest: transformed,
        requestHeaders: traceHeaders,
        startedAt,
        startedAtMs,
        responseStatus: upstream.status,
        upstreamResponseBody: errText,
        anthropicResponseBody: errorBody,
        responseHeaders: upstream.headers,
      })
    }
    return Response.json(
      errorBody,
      { status: policyError ? 403 : upstream.status, headers: networkSettings.retryHeaders },
    )
  }

  const costCurrency = usageCostCurrency(upstream.url || url)
  if (isStream) {
    if (!upstream.body) {
      if (traceContext) {
        recordProxyTraceInBackground({
          callId: traceCallId,
          context: traceContext,
          model: body.model,
          upstreamUrl: url,
          upstreamRequest: transformed,
          requestHeaders: traceHeaders,
          startedAt,
          startedAtMs,
          error: new Error('Upstream returned no body for stream'),
        })
      }
      return missingStreamResponse(networkSettings.retryHeaders)
    }
    const stream = withStreamIdleTimeout(upstream.body, networkSettings.aiRequestTimeoutMs)
    // The protocol observer also retains upstream error codes. Filter before
    // both the observer and the Responses-to-Messages conversion.
    const upstreamBody = siHub ? siHubEventStream(stream) : stream
    const observedBody = traceContext?.protocolTrace
      ? observeProtocolStream(upstreamBody, traceContext.protocolTrace) : upstreamBody
    const converted = openaiResponsesStreamToAnthropic(observedBody, body.model, { costCurrency })
    const anthropicStream = azure ? redactCloudStreamErrors(converted, cloudErrorRedactor(apiKey, auth)) : converted
    const tracedStream = traceContext
      ? captureTraceStream(anthropicStream, async (bodySnapshot, error, protocolTraceEnd) => {
          await recordProxyTrace({
            callId: traceCallId,
            context: traceContext,
            model: body.model,
            upstreamUrl: url,
            upstreamRequest: transformed,
            requestHeaders: traceHeaders,
            startedAt,
            startedAtMs,
            responseStatus: 200,
            responseBodySnapshot: bodySnapshot,
            protocolTraceEnd,
            responseHeaders: siHub ? siHubResponseHeaders(upstream, true) : upstream.headers,
            ...(error ? { error: siHub ? new Error(siHubTransportMessage) : error } : {}),
          })
        })
      : anthropicStream
    return new Response(tracedStream, {
      status: 200,
      headers: proxyStreamHeaders(networkSettings.retryHeaders),
    })
  }

  // Non-streaming
  const responseBody = await upstream.json()
  const policyError = getOpenAIPolicyError(responseBody)
  if (siHub && (policyError || responseBody?.error || responseBody?.status === 'failed')) {
    return siHubHttpError(upstream, responseBody, siHubTrace)
  }
  const anthropicResponse = policyError
    ? { type: 'error', error: { type: 'permission_error', ...policyError } }
    : openaiResponsesToAnthropic(responseBody, body.model, { costCurrency })
  if (traceContext) {
    recordProxyTraceInBackground({
      callId: traceCallId,
      context: traceContext,
      model: body.model,
      upstreamUrl: url,
      upstreamRequest: transformed,
      requestHeaders: traceHeaders,
      startedAt,
      startedAtMs,
      responseStatus: 200,
      upstreamResponseBody: responseBody,
      anthropicResponseBody: anthropicResponse,
      responseHeaders: siHub ? siHubResponseHeaders(upstream) : upstream.headers,
    })
  }
  return Response.json(anthropicResponse, { status: policyError ? 403 : 200 })
}

/** Native cloud protocols share the binding, timeout, tracing and stream lifetime. */
async function handleCloud(
  body: AnthropicRequest,
  target: CloudTarget,
  networkSettings: ProxyNetworkSettings,
  traceContext: ProxyTraceContext | null,
  budgetSource: RequestCompatibilityOptions['budgetSource'],
): Promise<Response> {
  const isStream = body.stream === true
  const { url, headers: upstreamRequestHeaders, protocol, transformed, serialized } =
    await prepareCloudRequest(target, body, budgetSource)
  const redact = cloudErrorRedactor(target.apiKey, upstreamRequestHeaders)
  const proxyOptions = getNetworkProxyFetchOptions(networkSettings, url)
  const send = (payload: string, signal?: AbortSignal) => {
    const binding = networkSettings.bindingSignal
    const bindingSignal = binding && signal ? AbortSignal.any([binding, signal]) : binding ?? signal
    return fetchUpstreamWithTimeout(url, {
      method: 'POST', headers: upstreamRequestHeaders, body: payload, redirect: 'error', ...proxyOptions,
    }, signal ? { ...networkSettings, bindingSignal } : networkSettings, isStream)
  }
  const startedAtMs = Date.now()
  const startedAt = new Date(startedAtMs).toISOString()
  const traceCallId = traceContext
    ? startProxyTraceCall({
        context: traceContext,
        model: body.model,
        upstreamUrl: url,
        upstreamRequest: transformed,
        requestHeaders: upstreamRequestHeaders,
        startedAt,
      })
    : undefined
  const trace = (fields: Partial<RecordProxyTraceInput>) => {
    if (!traceContext) return
    recordProxyTraceInBackground({
      callId: traceCallId,
      context: traceContext,
      model: body.model,
      upstreamUrl: url,
      upstreamRequest: transformed,
      requestHeaders: upstreamRequestHeaders,
      startedAt,
      startedAtMs,
      ...fields,
    })
  }

  let upstream: Response
  try {
    upstream = await send(serialized)
  } catch (err) {
    const failure = cloudFailure(err, redact)
    trace({ error: new Error(failure.body.error.message) })
    return Response.json(failure.body, { status: failure.status })
  }

  if (!upstream.ok) {
    const errText = redact(await upstream.text().catch(() => ''))
    const errorBody = {
      type: 'error',
      error: { type: cloudErrorType(upstream.status), message: `Upstream returned HTTP ${upstream.status}: ${errText.slice(0, 500)}` },
    }
    trace({
      responseStatus: upstream.status,
      upstreamResponseBody: errText,
      anthropicResponseBody: errorBody,
      responseHeaders: upstream.headers,
    })
    return Response.json(errorBody, {
      status: upstream.status,
      headers: networkSettings.retryHeaders,
    })
  }

  // Only the first request is traced; continuations carry the same body plus a token.
  const requestId = upstream.headers.get('x-amzn-requestid')
  let continuationHeaders: Headers | undefined
  const resend = async (continuationToken: string, signal?: AbortSignal): Promise<Response> => {
    // Retrying the outer request would restart an accepted generation, even
    // if the continuation failed before receiving its response headers.
    continuationHeaders = new Headers({ 'x-should-retry': 'false' })
    networkSettings.bindingSignal?.throwIfAborted()
    signal?.throwIfAborted()
    const budget = networkSettings.standaloneBudget
    if (budget) {
      if (budget.remaining <= 0) throw new GeminiUpstreamError('No API attempts left for Gemini continuation')
      budget.remaining--
    }
    const response = await send(JSON.stringify({ ...transformed, continuationToken }), signal)
    setRetryAfter(continuationHeaders, response.headers.get('retry-after'), response.headers.get('retry-after-ms'))
    if (response.ok) return response
    const errText = await response.text().catch(() => '')
    let message: string | undefined
    try {
      message = geminiErrorMessage(JSON.parse(errText))
    } catch {
      // An unstructured failure keeps its raw text below.
    }
    throw new GeminiUpstreamError(
      `Gemini continuation returned HTTP ${response.status}: ${redact(message ?? errText).slice(0, 500)}`,
      response.status,
    )
  }

  if (isStream) {
    if (!upstream.body) {
      trace({ error: new Error('Upstream returned no body for stream') })
      return missingStreamResponse(networkSettings.retryHeaders)
    }
    const idle = (stream: ReadableStream<Uint8Array>) => withStreamIdleTimeout(stream, networkSettings.aiRequestTimeoutMs)
    const source = idle(upstream.body)
    let anthropicStream = source
    if (protocol === 'bedrock_converse') {
      anthropicStream = bedrockConverseStreamToAnthropic(source, body.model, requestId, redact)
    } else if (protocol === 'gemini') {
      anthropicStream = geminiStreamToAnthropic(source, body.model, async (token, signal) => {
        const response = await resend(token, signal)
        if (!response.body) throw new GeminiUpstreamError('Gemini continuation returned no body for stream')
        return idle(response.body)
      }, redact)
    } else {
      anthropicStream = redactCloudStreamErrors(source, redact)
    }
    const tracedStream = traceContext
      ? captureTraceStream(anthropicStream, async (bodySnapshot, error, protocolTraceEnd) => {
          await recordProxyTrace({
            callId: traceCallId,
            context: traceContext,
            model: body.model,
            upstreamUrl: url,
            upstreamRequest: transformed,
            requestHeaders: upstreamRequestHeaders,
            startedAt,
            startedAtMs,
            responseStatus: 200,
            responseBodySnapshot: bodySnapshot,
            protocolTraceEnd,
            responseHeaders: upstream.headers,
            ...(error ? { error } : {}),
          })
        })
      : anthropicStream
    return new Response(tracedStream, {
      status: 200,
      headers: proxyStreamHeaders(networkSettings.retryHeaders),
    })
  }

  // Non-streaming
  try {
    const responseBody = await upstream.json()
    const anthropicResponse = await cloudResponseToAnthropic(
      protocol, responseBody, body.model, requestId, async token => (await resend(token)).json(),
    )
    trace({
      responseStatus: upstream.status, upstreamResponseBody: responseBody,
      anthropicResponseBody: anthropicResponse, responseHeaders: upstream.headers,
    })
    return Response.json(anthropicResponse)
  } catch (err) {
    const failure = cloudFailure(err, redact, err instanceof GeminiUpstreamError ? err.status : undefined)
    trace({ responseStatus: failure.status, anthropicResponseBody: failure.body, responseHeaders: upstream.headers })
    return Response.json(failure.body, {
      status: failure.status, headers: continuationHeaders ?? networkSettings.retryHeaders,
    })
  }
}

function buildProxyTraceContext(
  trace: ProxyTraceOwner | null,
  config: ResolvedProxyProvider,
  anthropicRequest: AnthropicRequest,
): ProxyTraceContext | null {
  if (!trace || config.allowLocalRecording === false) return null
  // Keep only the permission callback from the original binding in the write queue.
  const { canRecordLocally } = config
  const canWrite = () => canRecordLocally?.() !== false && trace.canWrite()
  if (!canWrite()) return null
  return {
    owner: { sessionId: trace.sessionId, canWrite },
    provider: {
      id: config.id,
      name: config.name,
      format: config.apiFormat,
    },
    anthropicRequest,
  }
}

function createProxyTraceRequestBody(context: ProxyTraceContext, upstreamRequest: unknown): Record<string, unknown> {
  return upstreamRequest
    ? {
        anthropic: context.anthropicRequest,
        upstream: upstreamRequest,
      }
    : {
        anthropic: context.anthropicRequest,
      }
}

function startProxyTraceCall({
  context,
  model,
  upstreamUrl,
  upstreamRequest,
  requestHeaders,
  startedAt,
}: {
  context: ProxyTraceContext
  model: string
  upstreamUrl: string
  upstreamRequest: unknown
  requestHeaders: Record<string, string>
  startedAt: string
}): string | undefined {
  if (!context.owner.canWrite()) return
  const callId = createTraceCallId()
  void traceCaptureService.recordCall({
    id: callId,
    ...context.owner,
    source: 'proxy',
    provider: context.provider,
    model,
    status: 'pending',
    startedAt,
    request: {
      method: 'POST',
      url: upstreamUrl,
      headers: requestHeaders,
      bodySnapshot: createTraceBodySnapshot({
        pending: true,
        note: 'proxy request body captured on call completion',
      }),
    },
    metadata: {
      phase: 'upstream_fetch_started',
      ...(context.protocolTrace ? { protocolTrace: context.protocolTrace.snapshot() } : {}),
    },
  })
  void traceCaptureService.recordEvent({
    ...context.owner,
    callId,
    source: 'proxy',
    provider: context.provider,
    model,
    timestamp: startedAt,
    phase: 'upstream_fetch_started',
    severity: 'info',
    title: 'Upstream fetch started',
    metadata: {
      url: upstreamUrl,
    },
  })
  return callId
}

type RecordProxyTraceInput = {
  callId?: string
  context: ProxyTraceContext
  model: string
  upstreamUrl: string
  upstreamRequest: unknown
  requestHeaders?: Record<string, string>
  startedAt: string
  startedAtMs: number
  responseStatus?: number
  upstreamResponseBody?: unknown
  anthropicResponseBody?: unknown
  responseBodySnapshot?: TraceBodySnapshot
  responseHeaders?: Headers
  error?: unknown
  protocolTraceEnd?: Exclude<ProtocolTraceTransport, 'open'>
}

function recordProxyTraceInBackground(input: RecordProxyTraceInput): void {
  void recordProxyTrace(input).catch(() => {})
}

async function recordProxyTrace({
  callId,
  context,
  model,
  upstreamUrl,
  upstreamRequest,
  requestHeaders,
  startedAt,
  startedAtMs,
  responseStatus,
  upstreamResponseBody,
  anthropicResponseBody,
  responseBodySnapshot,
  responseHeaders,
  error,
  protocolTraceEnd,
}: RecordProxyTraceInput): Promise<void> {
  if (!context.owner.canWrite()) return
  const completedAt = new Date().toISOString()
  const requestBody = createProxyTraceRequestBody(context, upstreamRequest)
  const responseBody = anthropicResponseBody === undefined && upstreamResponseBody === undefined
    ? undefined
    : {
        ...(upstreamResponseBody !== undefined ? { upstream: upstreamResponseBody } : {}),
        ...(anthropicResponseBody !== undefined ? { anthropic: anthropicResponseBody } : {}),
      }

  const observer = context.protocolTrace
  if (observer) {
    if (upstreamResponseBody !== undefined) {
      if (typeof upstreamResponseBody !== 'string') observer.observeJson(upstreamResponseBody)
      else if (upstreamResponseBody.length <= 64 * 1024) {
        try { observer.observeJson(JSON.parse(upstreamResponseBody)) } catch { /* Unstructured HTTP error. */ }
      }
      observer.finish(error || (responseStatus ?? 200) >= 400 ? 'error' : 'non_stream')
    } else if (protocolTraceEnd) {
      observer.finish(protocolTraceEnd)
    } else if (error) {
      observer.finish('error')
    }
  }

  await traceCaptureService.recordCall({
    ...(callId ? { id: callId } : {}),
    ...context.owner,
    source: 'proxy',
    provider: context.provider,
    model,
    startedAt,
    completedAt,
    durationMs: Date.now() - startedAtMs,
    request: {
      method: 'POST',
      url: upstreamUrl,
      headers: requestHeaders,
      body: requestBody,
    },
    ...(responseStatus !== undefined
      ? {
          response: {
            status: responseStatus,
            headers: responseHeaders,
            ...(responseBodySnapshot ? { bodySnapshot: responseBodySnapshot } : { body: responseBody }),
          },
        }
      : {}),
    ...(error ? { error } : {}),
    metadata: {
      phase: error ? 'upstream_fetch_failed' : 'upstream_fetch_completed',
      ...(observer ? {
        protocolTrace: {
          ...observer.snapshot(),
          ...(protocolTraceEnd ? { delivery: protocolTraceEnd } : {}),
        },
      } : {}),
    },
  })
  if (!context.owner.canWrite()) return
  await traceCaptureService.recordEvent({
    ...context.owner,
    ...(callId ? { callId } : {}),
    source: 'proxy',
    provider: context.provider,
    model,
    timestamp: completedAt,
    phase: error ? 'upstream_fetch_failed' : 'upstream_fetch_completed',
    severity: error ? 'error' : responseStatus !== undefined && responseStatus >= 400 ? 'warning' : 'info',
    title: error ? 'Upstream fetch failed' : 'Upstream fetch completed',
    message: error instanceof Error ? error.message : error ? String(error) : undefined,
    metadata: {
      status: responseStatus,
      url: upstreamUrl,
    },
  })
}

function captureTraceStream(
  stream: ReadableStream<Uint8Array>,
  onComplete: (snapshot: TraceBodySnapshot, error?: unknown, end?: Exclude<ProtocolTraceTransport, 'open'>) => Promise<void>,
  contentEncoding?: string,
): ReadableStream<Uint8Array> {
  // The Anthropic passthrough forwards raw upstream bytes (`decompress:
  // false`), so a compressed SSE body would otherwise be stored as binary
  // garbage. Decompress the *trace copy* while it streams — the capture cap
  // applies to decoded output, so truncation, client cancellation, or an
  // upstream error leave a readable plain-text prefix instead of an
  // unterminated gzip member, and a highly compressible body cannot blow past
  // the memory cap before it is counted.
  const chunks: Uint8Array[] = []
  let bytes = 0
  let truncated = false
  let finalized = false
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null

  const captureDecoded = (chunk: Uint8Array) => {
    bytes += chunk.byteLength
    if (bytes <= TRACE_STREAM_CAPTURE_BYTES) {
      chunks.push(chunk)
    } else {
      truncated = true
    }
  }

  const finalize = async (error?: unknown, end: Exclude<ProtocolTraceTransport, 'open'> = 'eof') => {
    if (finalized) return
    finalized = true
    const joined = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0))
    let offset = 0
    for (const chunk of chunks) {
      joined.set(chunk, offset)
      offset += chunk.byteLength
    }
    const snapshot = createTraceBodySnapshot(
      unsupportedEncoding
        ? '[trace body unavailable: unsupported content encoding]'
        : unexpectedDecompressionFailure
          ? '[trace body unavailable: decompression failed]'
          : new TextDecoder().decode(joined),
      { alreadyTruncated: truncated },
    )
    await onComplete(snapshot, error, end).catch(() => {})
  }

  // The streaming branch decodes a *single* known codec (gzip/x-gzip or
  // deflate). Stacked or unknown encodings cannot be unwound here — mark the
  // trace unavailable instead of storing compressed bytes decoded as UTF-8.
  // The buffered path still unwinds every codec via decodeTraceBytes.
  const encodings = parseContentEncodings(contentEncoding)
  const singleKnownCodec = encodings.length === 1 && SUPPORTED_TRACE_CODECS.has(encodings[0]!)
  const unsupportedEncoding = encodings.length > 0 && !singleKnownCodec
  const decompressor = singleKnownCodec
    ? encodings[0] === 'deflate'
      ? createInflate()
      : createGunzip()
    : null
  // node:zlib streams honor the Writable backpressure contract: write()
  // returns false when the writable buffer is full and the caller must wait
  // for 'drain' before writing more. The trace copy is a side channel, but it
  // still must not buffer an unbounded amount of compressed input.
  let decompressorFailed = false
  let decompressorEnded = false
  // Explicitly ended by design (client cancel, capture cap, upstream read
  // error): an end() on an unterminated gzip member then errors as expected
  // and the decoded plain-text prefix is kept. Only a body that fails to
  // decompress while ending normally marks the trace unavailable — an error
  // from zlib is delivered asynchronously, so "ended before the error" is not
  // a reliable signal, but the ending path itself is.
  let activelyEnded = false
  let unexpectedDecompressionFailure = false
  let decompressEnded: Promise<void> = Promise.resolve()
  if (decompressor) {
    decompressor.on('data', captureDecoded)
    // Partial data is already captured; an error mid-stream must not surface
    // beyond the trace copy.
    decompressor.on('error', () => {
      if (!activelyEnded) {
        unexpectedDecompressionFailure = true
      }
      decompressorFailed = true
    })
    decompressEnded = new Promise(resolve => {
      decompressor.on('end', resolve)
      decompressor.on('error', resolve)
    })
  }

  // Resolve when the decompressor is ready for more input. An errored stream
  // never drains and rejects further writes, so failure also resolves — the
  // loop must stop feeding it afterwards. An end() from the cancel/cap path
  // may finish through 'finish'/'close' without ever emitting 'drain', so the
  // waiter settles on any of the terminal events or the read loop would hang
  // with the upstream reader lock never released.
  const waitForDecompressorDrain = (): Promise<void> => {
    if (!decompressor || decompressorFailed || decompressorEnded) return Promise.resolve()
    return new Promise<void>(resolve => {
      const settle = () => {
        decompressor.off('drain', settle)
        decompressor.off('error', settle)
        decompressor.off('finish', settle)
        decompressor.off('close', settle)
        resolve()
      }
      decompressor.once('drain', settle)
      decompressor.once('error', settle)
      decompressor.once('finish', settle)
      decompressor.once('close', settle)
    })
  }

  // End the decompressor gracefully instead of destroying it: destroy()
  // would drop data already written but not yet flushed as 'data', so a
  // cancelled or errored stream would lose the decoded prefix. end() flushes
  // what was received; an unterminated gzip member then errors, which
  // resolves decompressEnded through the error branch.
  const finishDecompressor = async () => {
    if (!decompressor) return
    if (!decompressorEnded) {
      decompressorEnded = true
      try {
        decompressor.end()
      } catch {
        decompressor.destroy()
        return
      }
    }
    await decompressEnded
  }

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      reader = stream.getReader()
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          controller.enqueue(value)
          if (decompressor) {
            if (!decompressorFailed && !decompressorEnded) {
              if (truncated) {
                // The decoded trace already exceeded the capture cap: stop
                // feeding the decompressor so the trace side work cannot
                // grow without bound or delay upstream cancellation. end()
                // flushes the bytes already accepted, preserving the
                // captured plain-text prefix.
                decompressorEnded = true
                activelyEnded = true
                decompressor.end()
              } else if (!decompressor.write(value)) {
                await waitForDecompressorDrain()
              }
            }
          } else if (!unsupportedEncoding) {
            captureDecoded(value)
          }
        }
        controller.close()
        await finishDecompressor()
        void finalize()
      } catch (err) {
        controller.error(err)
        activelyEnded = true
        await finishDecompressor()
        void finalize(err, 'error')
      } finally {
        reader?.releaseLock()
        reader = null
      }
    },
    async cancel(reason) {
      const error = reason instanceof Error
        ? reason
        : new Error(reason ? `Stream cancelled: ${String(reason)}` : 'Stream cancelled')
      activelyEnded = true
      await finishDecompressor()
      void finalize(error, 'cancelled')
      await reader?.cancel(reason).catch(() => undefined)
    },
  })
}
