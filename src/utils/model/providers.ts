import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from '../../services/analytics/index.js'
import {
  resolveModelApiBaseUrl,
  resolveModelApiRule,
  supportsClientIdentityOption,
} from '../../shared/modelApiFormats.js'
import { isEnvTruthy } from '../envUtils.js'
import { PROVIDER_CLIENT_IDENTITY_ENV_KEY } from '../managedEnvConstants.js'
import { readProviderEnv } from './providerEnvScope.js'

export type APIProvider =
  | 'firstParty'
  | 'bedrock'
  | 'vertex'
  | 'foundry'
  | 'azureOpenAI'

export function getAPIProvider(): APIProvider {
  return isEnvTruthy(process.env.CLAUDE_CODE_USE_BEDROCK)
    ? 'bedrock'
    : isEnvTruthy(process.env.CLAUDE_CODE_USE_VERTEX)
      ? 'vertex'
      : isEnvTruthy(process.env.CLAUDE_CODE_USE_FOUNDRY)
        ? 'foundry'
        : isEnvTruthy(process.env.CLAUDE_CODE_USE_AZURE_OPENAI)
          ? 'azureOpenAI'
        : 'firstParty'
}

export function getAPIProviderForStatsig(): AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS {
  return getAPIProvider() as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
}

/**
 * Check if ANTHROPIC_BASE_URL is a first-party Anthropic API URL.
 * Returns true if not set (default API) or points to api.anthropic.com
 * (or api-staging.anthropic.com for ant users).
 */
export function isFirstPartyAnthropicBaseUrl(): boolean {
  const baseUrl = readProviderEnv('ANTHROPIC_BASE_URL')
  if (!baseUrl) {
    return true
  }
  try {
    const host = new URL(baseUrl).host
    const allowedHosts = ['api.anthropic.com']
    if (process.env.USER_TYPE === 'ant') {
      allowedHosts.push('api-staging.anthropic.com')
    }
    return allowedHosts.includes(host)
  } catch {
    return false
  }
}

export function hasAnthropicCompatibleThirdPartyConfig(): boolean {
  return getAPIProvider() !== 'firstParty' || !isFirstPartyAnthropicBaseUrl()
}

/** Only the provider serving this request can opt out of the injected role. */
export function omitClientIdentityForModel(
  env: Readonly<Record<string, string | undefined>>,
  model: string,
): boolean {
  const policy = env[PROVIDER_CLIENT_IDENTITY_ENV_KEY]
  const baseUrl = env.ANTHROPIC_BASE_URL
  if (!policy || !baseUrl || !supportsClientIdentityOption('anthropic', baseUrl)) return false
  if (policy === 'omit') return true

  // Mixed-protocol gateways send their ordered model rules. The provider's
  // default format was checked before the host emitted the policy.
  try {
    const rules: unknown = JSON.parse(policy)
    if (!Array.isArray(rules) || rules.length === 0) return false
    for (const rule of rules) {
      if (typeof rule?.apiFormat !== 'string' || !rule.apiFormat.trim()) return false
      if (rule.baseUrl !== undefined && typeof rule.baseUrl !== 'string') return false
      if (!Array.isArray(rule.prefixes) || rule.prefixes.length === 0) return false
      if (rule.prefixes.some((prefix: unknown) => typeof prefix !== 'string' || !prefix.trim())) return false
    }
    const rule = resolveModelApiRule(rules, model)
    return !rule || supportsClientIdentityOption(rule.apiFormat, resolveModelApiBaseUrl(baseUrl, rule))
  } catch {
    return false
  }
}
