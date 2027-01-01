import { AGENT_BINDINGS_PATH } from '../../server/localAccessAuth.js'
import { isFreeBudgetProxyPath } from '../../server/proxy/echoFlowMainFreeRetry.js'
import { ensureStandaloneProviderProxy, standaloneAccountProxyForAgent } from '../../server/proxy/standaloneProviderProxy.js'
import { attributionHeaderEnvForModel } from '../../server/services/attributionHeaderPolicy.js'
import {
  getNetworkProxyUrl,
  loadNetworkSettings,
  resolveProviderNetworkSettings,
} from '../../server/services/networkSettings.js'
import {
  accountProxyRevision,
  buildProviderManagedEnv,
  readSavedProviderRuntime,
  resolveProviderApiFormat,
  usesAccountProxy,
} from '../../server/services/providerRuntimeEnv.js'
import type { ProviderProxyConfig, SavedProvider } from '../../server/types/provider.js'
import { getClaudeConfigHomeDir, isEnvTruthy } from '../envUtils.js'
import type { ProviderRoute } from './providerEnvScope.js'
import { readLegacyProductEnv } from '../../shared/brandCompatibility.js'

const ALIAS_SLOT_ENV: Record<string, string> = {
  haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
  fable: 'ANTHROPIC_DEFAULT_FABLE_MODEL',
}

export class AgentProviderUnavailableError extends Error {
  constructor(agentType: string, providerId: string, reason: 'missing' | 'binding' = 'missing') {
    super(reason === 'binding'
      ? `Agent "${agentType}" could not bind provider "${providerId}" to its current account. Check the sign-in and reopen the session.`
      : `Agent "${agentType}" is configured to use provider "${providerId}", which is not a saved API provider. ` +
        'Choose an available provider for this Agent in Settings → Agents, or remove its provider.',
    )
    this.name = 'AgentProviderUnavailableError'
  }
}

/**
 * A host-managed CLI reaches format-translating providers through the desktop
 * server's proxy, exactly like a session on that provider. Anywhere else the
 * in-process proxy serves the same handler.
 */
function getHostProxyPort(): number | undefined {
  if (!isEnvTruthy(process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST)) return undefined
  const serverUrl = readLegacyProductEnv('DESKTOP_SERVER_URL')
  if (!serverUrl) return undefined
  try {
    const url = new URL(serverUrl)
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname) ||
        url.username || url.password || url.pathname !== '/' || url.search || url.hash) return undefined
    const port = Number(url.port)
    return Number.isInteger(port) && port > 0 ? port : undefined
  } catch {
    return undefined
  }
}

// A process reference issued by the child cannot be used by the host. Ask
// the owner of the local proxy to pin this exact account before the first turn.
async function resolveAccountProxy(provider: SavedProvider) {
  if (!isEnvTruthy(process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST)) {
    return standaloneAccountProxyForAgent(provider)
  }
  const serverPort = getHostProxyPort()
  const token = readLegacyProductEnv('LOCAL_ACCESS_TOKEN')?.trim()
  if (!serverPort || !token) return
  const authorization = 'Bearer ' + token
  try {
    const response = await fetch(`http://127.0.0.1:${serverPort}${AGENT_BINDINGS_PATH}`, {
      method: 'POST',
      headers: {
        authorization,
        'x-agentmates-provider-id': provider.id,
        'if-match': '"' + accountProxyRevision(provider, authorization) + '"',
      },
      redirect: 'error',
      proxy: false,
      signal: AbortSignal.timeout(5_000),
    })
    if (!response.ok) {
      await response.body?.cancel()
      return
    }
    const proxyPath = await response.text()
    if (provider.credentialSource?.kind === 'echoflow-main-free' && isFreeBudgetProxyPath(proxyPath)) {
      return { serverPort, proxyPath }
    }
    if (/^\/proxy\/providers\/~process-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(proxyPath)) {
      return { serverPort, proxyPath }
    }
  } catch {
    // A missing or incompatible host cannot safely fall back to a mutable ID.
    return
  }
}

function resolveRouteModel(env: Record<string, string>, spec: string | undefined): string | undefined {
  const trimmed = spec?.trim()
  const alias = trimmed?.toLowerCase()
  if (!trimmed || alias === 'inherit') return env.ANTHROPIC_MODEL
  const slotEnv = alias ? ALIAS_SLOT_ENV[alias] : undefined
  if (!slotEnv) return trimmed
  return env[slotEnv] || (alias === 'fable' ? env.ANTHROPIC_DEFAULT_OPUS_MODEL : undefined) || env.ANTHROPIC_MODEL
}

/**
 * The session's proxy env was built from the session provider's network
 * override; a provider reached directly needs the global setting with its own.
 */
async function resolveDirectProxyUrl(providerProxy: ProviderProxyConfig | undefined): Promise<string | null | undefined> {
  try {
    return getNetworkProxyUrl(resolveProviderNetworkSettings(await loadNetworkSettings(), providerProxy))
  } catch {
    // An unavailable system-proxy bridge keeps the session's process proxy.
    return undefined
  }
}

export async function resolveAgentProviderRoute({
  agentType,
  providerId,
  model,
}: {
  agentType: string
  providerId: string
  model?: string
}): Promise<ProviderRoute> {
  const saved = readSavedProviderRuntime(getClaudeConfigHomeDir(), providerId)
  if (!saved) throw new AgentProviderUnavailableError(agentType, providerId)
  const { provider } = saved
  const account = usesAccountProxy(provider)
  const proxy = account ? await resolveAccountProxy(provider) : {
    proxyPath: `/proxy/providers/${provider.id}`,
    ...(saved.needsProxy ? { serverPort: getHostProxyPort() ?? ensureStandaloneProviderProxy() } : {}),
  }
  if (!proxy) throw new AgentProviderUnavailableError(agentType, providerId, 'binding')
  const env = buildProviderManagedEnv(provider, proxy)
  const routeModel = resolveRouteModel(env, model)
  if (!routeModel) throw new AgentProviderUnavailableError(agentType, providerId)
  // Keep the local credential on loopback even if the session uses HTTP_PROXY.
  let proxyUrl: string | null | undefined
  if (account) proxyUrl = null
  else if (!saved.needsProxy) proxyUrl = await resolveDirectProxyUrl(provider.proxy)
  return {
    providerId: provider.id,
    providerName: provider.name,
    model: routeModel,
    env: {
      ...env,
      ANTHROPIC_MODEL: routeModel,
      // The provider env derives this from its main slot; the Agent may use another.
      ...attributionHeaderEnvForModel(routeModel),
      ECHOFLOW_TRACE_PROVIDER_ID: provider.id,
      ECHOFLOW_TRACE_PROVIDER_NAME: provider.name,
      ECHOFLOW_TRACE_PROVIDER_FORMAT: resolveProviderApiFormat(provider),
    },
    ...(proxyUrl !== undefined ? { proxyUrl } : {}),
  }
}
