import type { OpenAICodexTurnState } from '../openaiAuth/turnState.js'
import Anthropic, { type ClientOptions } from '@anthropic-ai/sdk'
import { normalizeAnthropicBaseUrl } from './anthropicBaseUrl.js'
import { randomUUID } from 'crypto'
import type { ProjectIdCallback } from 'google-auth-library'
import {
  checkAndRefreshOAuthTokenIfNeeded,
  getAnthropicApiKey,
  getApiKeyFromApiKeyHelper,
  getClaudeAIOAuthTokens,
  isClaudeAISubscriber,
  refreshAndGetAwsCredentials,
  refreshGcpCredentialsIfNeeded,
} from 'src/utils/auth.js'
import { signClaudeCodeCCHBody } from 'src/utils/claudeCodeCch.js'
import { getUserAgent } from 'src/utils/http.js'
import { getSmallFastModel } from 'src/utils/model/model.js'
import {
  getAPIProvider,
  isFirstPartyAnthropicBaseUrl,
} from 'src/utils/model/providers.js'
import { getProxyFetchOptions } from 'src/utils/proxy.js'
import {
  getIsNonInteractiveSession,
  getSessionId,
} from '../../bootstrap/state.js'
import { getOauthConfig } from '../../constants/oauth.js'
import {
  buildOpenAICodexFetch,
  OPENAI_OAUTH_DUMMY_KEY,
  shouldUseOpenAICodexAuth,
} from '../openaiAuth/fetch.js'
import { isOpenAIResponsesModel, shouldForceOpenAICodexProvider } from '../openaiAuth/models.js'
import {
  buildGrokFetch,
  GROK_OAUTH_DUMMY_KEY,
  shouldUseGrokAuth,
} from '../grokAuth/fetch.js'
import { DEEPSEEK_OAUTH_DUMMY_KEY } from '../deepseekAuth/client.js'
import { buildDeepSeekFetch } from '../deepseekAuth/fetch.js'
import { buildProviderMediaFetch } from './providerMedia/fetch.js'
import { bindProvider, type RequestAuthorization } from './requestAuthorization.js'
import type { ApiAttemptBudget } from './withRetry.js'
import {
  getProviderRouteForModel,
  getRequestProviderRoute,
  type ProviderRoute,
} from '../../utils/model/providerEnvScope.js'
import { isDebugToStdErr, logForDebugging } from '../../utils/debug.js'
import {
  getAWSRegion,
  getVertexRegionForModel,
  isEnvTruthy,
} from '../../utils/envUtils.js'
import { readLegacyProductEnv } from '../../shared/brandCompatibility.js'

export { shouldForceOpenAICodexProvider }

/**
 * Environment variables for different client types:
 *
 * Direct API:
 * - ANTHROPIC_API_KEY: Required for direct API access
 *
 * AWS Bedrock:
 * - AWS credentials configured via aws-sdk defaults
 * - AWS_REGION or AWS_DEFAULT_REGION: Sets the AWS region for all models (default: us-east-1)
 * - ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION: Optional. Override AWS region specifically for the small fast model (Haiku)
 *
 * Foundry (Azure):
 * - ANTHROPIC_FOUNDRY_RESOURCE: Your Azure resource name (e.g., 'my-resource')
 *   For the full endpoint: https://{resource}.services.ai.azure.com/anthropic/v1/messages
 * - ANTHROPIC_FOUNDRY_BASE_URL: Optional. Alternative to resource - provide full base URL directly
 *   (e.g., 'https://my-resource.services.ai.azure.com')
 *
 * Authentication (one of the following):
 * - ANTHROPIC_FOUNDRY_API_KEY: Your Microsoft Foundry API key (if using API key auth)
 * - Azure AD authentication: If no API key is provided, uses DefaultAzureCredential
 *   which supports multiple auth methods (environment variables, managed identity,
 *   Azure CLI, etc.). See: https://docs.microsoft.com/en-us/javascript/api/@azure/identity
 *
 * Vertex AI:
 * - Model-specific region variables (highest priority):
 *   - VERTEX_REGION_CLAUDE_3_5_HAIKU: Region for Claude 3.5 Haiku model
 *   - VERTEX_REGION_CLAUDE_HAIKU_4_5: Region for Claude Haiku 4.5 model
 *   - VERTEX_REGION_CLAUDE_3_5_SONNET: Region for Claude 3.5 Sonnet model
 *   - VERTEX_REGION_CLAUDE_3_7_SONNET: Region for Claude 3.7 Sonnet model
 * - CLOUD_ML_REGION: Optional. The default GCP region to use for all models
 *   If specific model region not specified above
 * - ANTHROPIC_VERTEX_PROJECT_ID: Required. Your GCP project ID
 * - Standard GCP credentials configured via google-auth-library
 *
 * Priority for determining region:
 * 1. Hardcoded model-specific environment variables
 * 2. Global CLOUD_ML_REGION variable
 * 3. Default region from config
 * 4. Fallback region (us-east5)
 */

function createStderrLogger(): ClientOptions['logger'] {
  return {
    error: (msg, ...args) =>
      // biome-ignore lint/suspicious/noConsole:: intentional console output -- SDK logger must use console
      console.error('[Anthropic SDK ERROR]', msg, ...args),
    // biome-ignore lint/suspicious/noConsole:: intentional console output -- SDK logger must use console
    warn: (msg, ...args) => console.error('[Anthropic SDK WARN]', msg, ...args),
    // biome-ignore lint/suspicious/noConsole:: intentional console output -- SDK logger must use console
    info: (msg, ...args) => console.error('[Anthropic SDK INFO]', msg, ...args),
    debug: (msg, ...args) =>
      // biome-ignore lint/suspicious/noConsole:: intentional console output -- SDK logger must use console
      console.error('[Anthropic SDK DEBUG]', msg, ...args),
  }
}

export function resolveAnthropicClientApiKey({
  explicitApiKey,
  envAuthToken = process.env.ANTHROPIC_AUTH_TOKEN,
  envApiKey = process.env.ANTHROPIC_API_KEY,
  getFallbackApiKey = getAnthropicApiKey,
}: {
  explicitApiKey?: string
  envAuthToken?: string
  envApiKey?: string
  getFallbackApiKey?: () => string | null
}): string | null {
  if (envAuthToken && !explicitApiKey && !envApiKey) {
    return null
  }

  return explicitApiKey || getFallbackApiKey()
}

export function resolveManagedProviderProxyAccessToken({
  providerManagedByHost = process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST,
  apiKey = process.env.ANTHROPIC_API_KEY,
  baseUrl = process.env.ANTHROPIC_BASE_URL,
  localAccessToken = readLegacyProductEnv('LOCAL_ACCESS_TOKEN'),
  requestUrl = baseUrl,
}: {
  providerManagedByHost?: string
  apiKey?: string
  baseUrl?: string
  localAccessToken?: string
  requestUrl?: string
} = {}): string | null {
  const token = localAccessToken?.trim()
  if (
    !isEnvTruthy(providerManagedByHost) ||
    apiKey !== 'proxy-managed' ||
    !baseUrl ||
    !token
  ) {
    return null
  }

  try {
    const base = new URL(baseUrl)
    const request = new URL(requestUrl || baseUrl)
    const basePathname = base.pathname.replace(/\/+$/, '') || '/'
    const requestPathname = request.pathname.replace(/\/+$/, '') || '/'
    const isManagedProxyPath = basePathname === '/proxy' ||
      /^\/proxy\/providers\/[^/]+$/.test(basePathname)
    const isRequestWithinProxy = request.origin === base.origin &&
      (
        requestPathname === basePathname ||
        requestPathname.startsWith(`${basePathname}/`)
      )

    if (
      base.protocol !== 'http:' ||
      base.hostname !== '127.0.0.1' ||
      base.username ||
      base.password ||
      base.search ||
      base.hash ||
      request.username ||
      request.password ||
      !isManagedProxyPath ||
      !isRequestWithinProxy
    ) {
      return null
    }
  } catch {
    return null
  }

  return token
}

export function shouldUseOpenAICodexTransport({
  hasOpenAIAuth,
  isClaudeSubscriber,
  forceOpenAICodex,
  isOpenAIModel,
  hasAnthropicAuthToken,
  hasExplicitApiKey,
  hasFallbackApiKey,
}: {
  hasOpenAIAuth: boolean
  isClaudeSubscriber: boolean
  forceOpenAICodex: boolean
  isOpenAIModel: boolean
  hasAnthropicAuthToken: boolean
  hasExplicitApiKey: boolean
  hasFallbackApiKey: boolean
}): boolean {
  return (
    hasOpenAIAuth &&
    (!isClaudeSubscriber || forceOpenAICodex) &&
    (isOpenAIModel ||
      (!hasAnthropicAuthToken && !hasExplicitApiKey && !hasFallbackApiKey))
  )
}

// Keep the SDK's create overloads. Cloud providers can omit token counting
// and model discovery even when they support message creation.
type BetaMessages = Anthropic['beta']['messages']
export interface MessageClient extends Pick<Anthropic, 'baseURL' | 'apiKey' | 'authToken' | 'fetchOptions'> {
  messages: Pick<Anthropic['messages'], 'create'>
  beta: { messages: Pick<BetaMessages, 'create'> & Partial<Pick<BetaMessages, 'countTokens'>> }
  models?: Pick<Anthropic['models'], 'list'>
  withOptions(options: Partial<ClientOptions>): MessageClient
}

function cloudConstructor<T>(client: T): T {
  if (typeof client !== 'function') throw new TypeError('Invalid cloud client')
  // Check constructibility without running SDK initialization or authentication.
  Reflect.construct(Object, [], client)
  return client
}

// Resolve just the selected exports before OAuth, credential helpers or cloud metadata.
async function cloudModule<T extends object, R>(
  name: string,
  loading: Promise<T>,
  select: (module: T) => R,
): Promise<R> {
  try {
    const sdk = await loading
    if ('__stubMissing' in sdk) throw new TypeError('Unavailable module')
    return select(sdk)
  } catch {
    throw new Error(`Unavailable cloud dependency: ${name}`)
  }
}

async function loadCloudProvider() {
  if (isEnvTruthy(process.env.CLAUDE_CODE_USE_BEDROCK)) {
    const AnthropicBedrock = await cloudModule(
      '@anthropic-ai/bedrock-sdk', import('@anthropic-ai/bedrock-sdk'),
      sdk => cloudConstructor(sdk.AnthropicBedrock),
    )
    return { kind: 'bedrock' as const, AnthropicBedrock }
  }
  if (isEnvTruthy(process.env.CLAUDE_CODE_USE_FOUNDRY)) {
    const AnthropicFoundry = await cloudModule(
      '@anthropic-ai/foundry-sdk', import('@anthropic-ai/foundry-sdk'),
      sdk => cloudConstructor(sdk.AnthropicFoundry),
    )
    const key = process.env.ANTHROPIC_FOUNDRY_API_KEY
    const identity = key || isEnvTruthy(process.env.CLAUDE_CODE_SKIP_FOUNDRY_AUTH)
      ? undefined
      : await cloudModule('@azure/identity', import('@azure/identity'), sdk => {
          const { getBearerTokenProvider, DefaultAzureCredential } = sdk
          if (typeof getBearerTokenProvider !== 'function') throw new TypeError('Invalid Azure token provider')
          return { getBearerTokenProvider, DefaultAzureCredential: cloudConstructor(DefaultAzureCredential) }
        })
    return { kind: 'foundry' as const, AnthropicFoundry, key, identity }
  }
  if (isEnvTruthy(process.env.CLAUDE_CODE_USE_VERTEX)) {
    const skipAuth = isEnvTruthy(process.env.CLAUDE_CODE_SKIP_VERTEX_AUTH)
    const AnthropicVertex = await cloudModule(
      '@anthropic-ai/vertex-sdk', import('@anthropic-ai/vertex-sdk'),
      sdk => cloudConstructor(sdk.AnthropicVertex),
    )
    const auth = await cloudModule('google-auth-library', import('google-auth-library'), sdk => ({
      GoogleAuth: cloudConstructor(sdk.GoogleAuth),
      PassThroughClient: skipAuth ? cloudConstructor(sdk.PassThroughClient) : undefined,
    }))
    return { kind: 'vertex' as const, AnthropicVertex, ...auth }
  }
  return null
}

export async function getAnthropicClient({
  apiKey,
  maxRetries,
  model,
  fetchOverride,
  apiAttemptBudget,
  source,
  openAITurnState,
  agentId,
  authorization = {},
}: {
  apiKey?: string
  maxRetries: number
  model?: string
  fetchOverride?: ClientOptions['fetch']
  apiAttemptBudget?: ApiAttemptBudget
  source?: string
  openAITurnState?: OpenAICodexTurnState
  agentId?: string
  authorization?: RequestAuthorization
}): Promise<MessageClient> {
  const containerId = process.env.CLAUDE_CODE_CONTAINER_ID
  const remoteSessionId = process.env.CLAUDE_CODE_REMOTE_SESSION_ID
  const clientApp = process.env.CLAUDE_AGENT_SDK_CLIENT_APP
  // An Agent pinned to another saved provider sends its own model there; the
  // session's endpoint, credential and headers never mix into that request.
  const providerRoute = getRequestProviderRoute() ?? getProviderRouteForModel(model)
  const customHeaders = getCustomHeaders(
    providerRoute
      ? providerRoute.env.ANTHROPIC_CUSTOM_HEADERS
      : process.env.ANTHROPIC_CUSTOM_HEADERS,
  )
  const defaultHeaders: { [key: string]: string } = {
    'x-app': 'cli',
    'User-Agent': getUserAgent(),
    'X-Claude-Code-Session-Id': getSessionId(),
    ...customHeaders,
    ...(containerId ? { 'x-claude-remote-container-id': containerId } : {}),
    ...(remoteSessionId
      ? { 'x-claude-remote-session-id': remoteSessionId }
      : {}),
    // SDK consumers can identify their app/library for backend analytics
    ...(clientApp ? { 'x-client-app': clientApp } : {}),
  }

  // Log API client configuration for HFI debugging
  logForDebugging(
    `[API:request] Creating client, ANTHROPIC_CUSTOM_HEADERS present: ${!!process.env.ANTHROPIC_CUSTOM_HEADERS}, has Authorization header: ${!!customHeaders['Authorization']}`,
  )

  // Add additional protection header if enabled via env var
  const additionalProtectionEnabled = isEnvTruthy(
    process.env.CLAUDE_CODE_ADDITIONAL_PROTECTION,
  )
  if (additionalProtectionEnabled) {
    defaultHeaders['x-anthropic-additional-protection'] = 'true'
  }

  if (providerRoute) {
    bindProvider(authorization, 'routed')
    return createProviderRouteClient(providerRoute, {
      defaultHeaders,
      maxRetries,
      fetchOverride,
      apiAttemptBudget,
      source,
    })
  }

  const cloud = await loadCloudProvider()
  logForDebugging('[API:auth] OAuth token check starting')
  await checkAndRefreshOAuthTokenIfNeeded()
  logForDebugging('[API:auth] OAuth token check complete')

  const forceGrok = isEnvTruthy(readLegacyProductEnv('GROK_OAUTH_PROVIDER'))
  // Selected account mode stays selected while signed out: the fetch wrapper
  // answers with a sign-in-required error instead of this request falling
  // through to a different credential.
  const usingDeepSeek = isEnvTruthy(readLegacyProductEnv('DEEPSEEK_OAUTH_PROVIDER'))
  const isClaudeSubscriber = forceGrok || usingDeepSeek ? false : isClaudeAISubscriber()
  const usingGrok = !usingDeepSeek && forceGrok && shouldUseGrokAuth()
  const hasOpenAIAuth = !usingDeepSeek && !usingGrok && shouldUseOpenAICodexAuth()
  const usingOpenAICodex = hasOpenAIAuth && shouldUseOpenAICodexTransport({
    hasOpenAIAuth,
    isClaudeSubscriber,
    forceOpenAICodex: shouldForceOpenAICodexProvider(),
    isOpenAIModel: !!model && isOpenAIResponsesModel(model),
    hasAnthropicAuthToken: !!process.env.ANTHROPIC_AUTH_TOKEN,
    hasExplicitApiKey: !!apiKey,
    hasFallbackApiKey: !process.env.ANTHROPIC_AUTH_TOKEN && !apiKey && !!getAnthropicApiKey(),
  })

  let resolvedFetch: ClientOptions['fetch']
  let transportKey: string | undefined
  if (usingDeepSeek) {
    bindProvider(authorization, 'deepseek')
    transportKey = DEEPSEEK_OAUTH_DUMMY_KEY
    resolvedFetch = buildDeepSeekFetch(fetchOverride, undefined, authorization, apiAttemptBudget)
  } else if (usingGrok) {
    bindProvider(authorization, 'grok')
    transportKey = GROK_OAUTH_DUMMY_KEY
    resolvedFetch = buildGrokFetch(fetchOverride, source, authorization)
  } else if (usingOpenAICodex) {
    bindProvider(authorization, 'openai')
    transportKey = OPENAI_OAUTH_DUMMY_KEY
    resolvedFetch = buildOpenAICodexFetch(fetchOverride, source, openAITurnState, agentId, authorization)
  } else {
    bindProvider(authorization, 'default')
    resolvedFetch = buildFetch(fetchOverride, source, undefined, apiAttemptBudget)
  }
  if (!isClaudeSubscriber && !transportKey) {
    await configureApiKeyHeaders(defaultHeaders, getIsNonInteractiveSession())
  }

  const stagingOAuthBaseUrl = process.env.USER_TYPE === 'ant' &&
    isEnvTruthy(process.env.USE_STAGING_OAUTH)
    ? getOauthConfig().BASE_API_URL
    : undefined
  const baseURL = stagingOAuthBaseUrl || process.env.ANTHROPIC_BASE_URL

  const ARGS = {
    defaultHeaders,
    maxRetries,
    timeout: parseInt(process.env.API_TIMEOUT_MS || String(600 * 1000), 10),
    dangerouslyAllowBrowser: true,
    fetchOptions: getProxyFetchOptions({
      forAnthropicAPI: true,
      targetUrl: baseURL,
    }),
    ...(resolvedFetch && {
      fetch: resolvedFetch,
    }),
  }
  if (cloud?.kind === 'bedrock') {
    const { AnthropicBedrock } = cloud
    // Use region override for small fast model if specified
    const awsRegion =
      model === getSmallFastModel() &&
      process.env.ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION
        ? process.env.ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION
        : getAWSRegion()

    const bearerToken = process.env.AWS_BEARER_TOKEN_BEDROCK
    const skipAuth =
      !!bearerToken || isEnvTruthy(process.env.CLAUDE_CODE_SKIP_BEDROCK_AUTH)
    const credentials = skipAuth ? null : await refreshAndGetAwsCredentials()
    const bedrockArgs = {
      ...ARGS,
      awsRegion,
      ...(skipAuth && { skipAuth: true }),
      ...(bearerToken && {
        defaultHeaders: {
          ...defaultHeaders,
          Authorization: `Bearer ${bearerToken}`,
        },
      }),
      ...(isDebugToStdErr() && { logger: createStderrLogger() }),
    }
    if (!credentials) return new AnthropicBedrock(bedrockArgs)
    return new AnthropicBedrock({
      ...bedrockArgs,
      awsAccessKey: credentials.accessKeyId,
      awsSecretKey: credentials.secretAccessKey,
      awsSessionToken: credentials.sessionToken,
    })
  }
  if (cloud?.kind === 'foundry') {
    const { AnthropicFoundry, identity, key } = cloud
    let azureADTokenProvider: (() => Promise<string>) | undefined
    if (identity) {
      azureADTokenProvider = identity.getBearerTokenProvider(
        new identity.DefaultAzureCredential(),
        'https://cognitiveservices.azure.com/.default',
      )
    } else if (!key) {
      azureADTokenProvider = () => Promise.resolve('')
    }

    const foundryArgs: ConstructorParameters<typeof AnthropicFoundry>[0] = {
      ...ARGS,
      ...(key && { apiKey: key }),
      ...(azureADTokenProvider && { azureADTokenProvider }),
      ...(isDebugToStdErr() && { logger: createStderrLogger() }),
    }
    return new AnthropicFoundry(foundryArgs)
  }
  if (cloud?.kind === 'vertex') {
    // Refresh GCP credentials if gcpAuthRefresh is configured and credentials are expired
    // This is similar to how we handle AWS credential refresh for Bedrock
    const { AnthropicVertex, GoogleAuth, PassThroughClient } = cloud
    if (!PassThroughClient) {
      await refreshGcpCredentialsIfNeeded()
    }

    // TODO: Cache either GoogleAuth instance or AuthClient to improve performance
    // Currently we create a new GoogleAuth instance for every getAnthropicClient() call
    // This could cause repeated authentication flows and metadata server checks
    // However, caching needs careful handling of:
    // - Credential refresh/expiration
    // - Environment variable changes (GOOGLE_APPLICATION_CREDENTIALS, project vars)
    // - Cross-request auth state management
    // See: https://github.com/googleapis/google-auth-library-nodejs/issues/390 for caching challenges

    // Prevent metadata server timeout by providing projectId as fallback
    // google-auth-library checks project ID in this order:
    // 1. Environment variables (GCLOUD_PROJECT, GOOGLE_CLOUD_PROJECT, etc.)
    // 2. Credential files (service account JSON, ADC file)
    // 3. gcloud config
    // 4. GCE metadata server (causes 12s timeout outside GCP)
    //
    // We only set projectId if user hasn't configured other discovery methods
    // to avoid interfering with their existing auth setup

    // Check project environment variables in same order as google-auth-library
    // See: https://github.com/googleapis/google-auth-library-nodejs/blob/main/src/auth/googleauth.ts
    const projectFromEnv =
      process.env['GCLOUD_PROJECT'] ||
      process.env['GOOGLE_CLOUD_PROJECT'] ||
      process.env['gcloud_project'] ||
      process.env['google_cloud_project']

    // Check for credential file paths (service account or ADC)
    // Note: We're checking both standard and lowercase variants to be safe,
    // though we should verify what google-auth-library actually checks
    const hasKeyFile =
      process.env['GOOGLE_APPLICATION_CREDENTIALS'] ||
      process.env['google_application_credentials']

    const proxyProjectId = process.env.ANTHROPIC_VERTEX_PROJECT_ID || projectFromEnv
    const googleAuth = PassThroughClient
      ? new GoogleAuth({
          authClient: new PassThroughClient(),
          projectId: proxyProjectId,
        })
      : new GoogleAuth({
          scopes: ['https://www.googleapis.com/auth/cloud-platform'],
          // Only use ANTHROPIC_VERTEX_PROJECT_ID as last resort fallback
          // This prevents the 12-second metadata server timeout when:
          // - No project env vars are set AND
          // - No credential keyfile is specified AND
          // - ADC file exists but lacks project_id field
          //
          // Risk: If auth project != API target project, this could cause billing/audit issues
          // Mitigation: Users can set GOOGLE_CLOUD_PROJECT to override
          ...(projectFromEnv || hasKeyFile
            ? {}
            : {
                projectId: process.env.ANTHROPIC_VERTEX_PROJECT_ID,
              }),
        })
    // PassThroughClient skips credentials, but GoogleAuth can still probe gcloud
    // and the metadata server if the SDK asks for an unconfigured project.
    if (PassThroughClient && !proxyProjectId) {
      googleAuth.getProjectId = missingVertexProxyProject
    }

    const vertexArgs: ConstructorParameters<typeof AnthropicVertex>[0] = {
      ...ARGS,
      region: getVertexRegionForModel(model),
      googleAuth,
      ...(isDebugToStdErr() && { logger: createStderrLogger() }),
    }
    return new AnthropicVertex(vertexArgs)
  }

  // Determine authentication method based on available tokens
  const clientConfig: ConstructorParameters<typeof Anthropic>[0] = {
    apiKey: transportKey ?? (isClaudeSubscriber ? null : resolveAnthropicClientApiKey({ explicitApiKey: apiKey })),
    authToken: transportKey ? null : isClaudeSubscriber ? getClaudeAIOAuthTokens()?.accessToken : undefined,
    // The SDK appends /v1 to every API path, including messages and token counts.
    ...(baseURL ? { baseURL: normalizeAnthropicBaseUrl(baseURL) } : {}),
    ...ARGS,
    ...(isDebugToStdErr() && { logger: createStderrLogger() }),
  }

  return new Anthropic(clientConfig)
}

function missingVertexProxyProject(): Promise<string>
function missingVertexProxyProject(callback: ProjectIdCallback): void
function missingVertexProxyProject(callback?: ProjectIdCallback): Promise<string> | void {
  const error = new Error(
    'Set ANTHROPIC_VERTEX_PROJECT_ID or a Google Cloud project ID for the Vertex proxy.',
  )
  if (callback) {
    queueMicrotask(() => callback(error))
    return
  }
  return Promise.reject(error)
}

function createProviderRouteClient(
  route: ProviderRoute,
  {
    defaultHeaders,
    maxRetries,
    fetchOverride,
    apiAttemptBudget,
    source,
  }: {
    defaultHeaders: Record<string, string>
    maxRetries: number
    fetchOverride?: ClientOptions['fetch']
    apiAttemptBudget?: ApiAttemptBudget
    source?: string
  },
): Anthropic {
  const { ANTHROPIC_AUTH_TOKEN: authToken, ANTHROPIC_API_KEY: apiKey, ANTHROPIC_BASE_URL: baseURL } = route.env
  // The SDK falls back to process.env for omitted credentials and always folds
  // in process.env.ANTHROPIC_CUSTOM_HEADERS. Both belong to the session's
  // provider, so pass the route's credentials explicitly and unset the
  // session-only headers (a null header is a removal).
  const routeHeaderNames = new Set(Object.keys(defaultHeaders).map(name => name.toLowerCase()))
  const sessionOnlyHeaders = Object.fromEntries(
    Object.keys(getCustomHeaders(process.env.ANTHROPIC_CUSTOM_HEADERS))
      .filter(name => !routeHeaderNames.has(name.toLowerCase()))
      .map(name => [name, null]),
  )
  return new Anthropic({
    apiKey: resolveAnthropicClientApiKey({
      envAuthToken: authToken,
      envApiKey: apiKey,
      getFallbackApiKey: () => apiKey || null,
    }),
    authToken: authToken || null,
    ...(baseURL ? { baseURL: normalizeAnthropicBaseUrl(baseURL) } : {}),
    defaultHeaders: { ...sessionOnlyHeaders, ...defaultHeaders },
    maxRetries,
    timeout: parseInt(process.env.API_TIMEOUT_MS || String(600 * 1000), 10),
    dangerouslyAllowBrowser: true,
    fetchOptions: getProxyFetchOptions({
      // The session's SSH auth socket forwards only to Anthropic.
      targetUrl: baseURL,
      proxyUrl: route.proxyUrl,
    }),
    fetch: buildFetch(fetchOverride, source, route, apiAttemptBudget),
    ...(isDebugToStdErr() && { logger: createStderrLogger() }),
  })
}

async function configureApiKeyHeaders(
  headers: Record<string, string>,
  isNonInteractiveSession: boolean,
): Promise<void> {
  const token =
    process.env.ANTHROPIC_AUTH_TOKEN ||
    (await getApiKeyFromApiKeyHelper(isNonInteractiveSession))
  if (token) {
    headers['Authorization'] = `Bearer ${token}`
  }
}

function getCustomHeaders(customHeadersEnv: string | undefined): Record<string, string> {
  const customHeaders: Record<string, string> = {}

  if (!customHeadersEnv) return customHeaders

  // Split by newlines to support multiple headers
  const headerStrings = customHeadersEnv.split(/\n|\r\n/)

  for (const headerString of headerStrings) {
    if (!headerString.trim()) continue

    // Parse header in format "Name: Value" (curl style). Split on first `:`
    // then trim — avoids regex backtracking on malformed long header lines.
    const colonIdx = headerString.indexOf(':')
    if (colonIdx === -1) continue
    const name = headerString.slice(0, colonIdx).trim()
    const value = headerString.slice(colonIdx + 1).trim()
    if (name) {
      customHeaders[name] = value
    }
  }

  return customHeaders
}

export const CLIENT_REQUEST_ID_HEADER = 'x-client-request-id'

function buildFetch(
  fetchOverride: ClientOptions['fetch'],
  source: string | undefined,
  route?: ProviderRoute,
  retryBudget?: ApiAttemptBudget,
): ClientOptions['fetch'] {
  // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
  const inner = buildProviderMediaFetch(fetchOverride ?? globalThis.fetch, { retryBudget })
  // Only send to the first-party API — Bedrock/Vertex/Foundry don't log it
  // and unknown headers risk rejection by strict proxies (inc-4029 class).
  // Agent routes only reach saved third-party providers.
  const injectClientRequestId = !route &&
    getAPIProvider() === 'firstParty' && isFirstPartyAnthropicBaseUrl()
  return (input, init) => {
    // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
    const headers = new Headers(init?.headers)
    // Authenticate only the exact host-managed loopback proxy request. Doing
    // this at the final fetch seam prevents request-level headers from replacing
    // the desktop credential and prevents that credential from reaching the
    // real provider; the server adds the upstream provider key itself.
    const requestUrl = input instanceof Request ? input.url : String(input)
    const localProxyToken = resolveManagedProviderProxyAccessToken({
      requestUrl,
      ...(route && {
        apiKey: route.env.ANTHROPIC_API_KEY,
        baseUrl: route.env.ANTHROPIC_BASE_URL,
      }),
    })
    if (localProxyToken) {
      headers.set('Authorization', `Bearer ${localProxyToken}`)
    }
    // Generate a client-side request ID so timeouts (which return no server
    // request ID) can still be correlated with server logs by the API team.
    // Callers that want to track the ID themselves can pre-set the header.
    if (injectClientRequestId && !headers.has(CLIENT_REQUEST_ID_HEADER)) {
      headers.set(CLIENT_REQUEST_ID_HEADER, randomUUID())
    }
    try {
      const id = headers.get(CLIENT_REQUEST_ID_HEADER)
      logForDebugging(
        `[API REQUEST] ${new URL(requestUrl).pathname}${id ? ` ${CLIENT_REQUEST_ID_HEADER}=${id}` : ''} source=${source ?? 'unknown'}`,
      )
    } catch {
      // never let logging crash the fetch
    }
    return inner(input, {
      ...init,
      // Without an explicit opt-out Bun re-reads the session's HTTP(S)_PROXY.
      ...(route?.proxyUrl === null && typeof Bun !== 'undefined' && { proxy: false }),
      headers,
      body: signClaudeCodeCCHBody(init?.body),
    })
  }
}
