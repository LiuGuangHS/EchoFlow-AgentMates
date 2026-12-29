import chalk from 'chalk'
import { exec } from 'child_process'
import { execa, execaSync } from 'execa'
import { mkdir, stat } from 'fs/promises'
import memoize from 'lodash-es/memoize.js'
import { isDeepStrictEqual } from 'node:util'
import { join } from 'path'
import { CLAUDE_AI_PROFILE_SCOPE } from 'src/constants/oauth.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import { getModelStrings } from 'src/utils/model/modelStrings.js'
import {
  getAPIProvider,
  isFirstPartyAnthropicBaseUrl,
} from 'src/utils/model/providers.js'
import {
  getIsNonInteractiveSession,
  preferThirdPartyAuthentication,
} from '../bootstrap/state.js'
import {
  getMockSubscriptionType,
  shouldUseMockSubscription,
} from '../services/mockRateLimits.js'
import { getOpenAIOAuthTokens } from '../services/openaiAuth/storage.js'
import {
  isOAuthTokenExpired,
  refreshOAuthToken,
  sameOAuthAccount,
  shouldUseClaudeAIAuth,
} from '../services/oauth/client.js'
import { getOauthProfileFromOauthToken } from '../services/oauth/getOauthProfile.js'
import {
  type OAuthProfileResponse,
  type OAuthTokens,
  parseStoredOAuthTokens,
  sameOAuthGrant,
  type SubscriptionType,
} from '../services/oauth/types.js'
import {
  getApiKeyFromFileDescriptor,
  getOAuthTokenFromFileDescriptor,
} from './authFileDescriptor.js'
import {
  maybeRemoveApiKeyFromMacOSKeychainThrows,
  normalizeApiKeyForConfig,
  replaceApiKeyInMacOSKeychain,
} from './authPortable.js'
import {
  checkStsCallerIdentity,
  clearAwsIniCache,
  isValidAwsStsOutput,
  loadStsClient,
} from './aws.js'
import { AwsAuthStatusManager } from './awsAuthStatusManager.js'
import { clearBetasCaches } from './betas.js'
import {
  type AccountInfo,
  checkHasTrustDialogAccepted,
  type GlobalConfig,
  getGlobalConfig,
  matchesStoredOAuthAccount,
  refreshGlobalConfigFromDisk,
  saveGlobalConfig,
} from './config.js'
import { logAntError, logForDebugging } from './debug.js'
import {
  getClaudeConfigHomeDir,
  isBareMode,
  isEnvTruthy,
  isRunningOnHomespace,
} from './envUtils.js'
import { errorMessage, getErrnoCode } from './errors.js'
import { execSyncWithDefaults_DEPRECATED } from './execFileNoThrow.js'
import * as lockfile from './lockfile.js'
import { logError } from './log.js'
import { memoizeWithTTLAsync } from './memoize.js'
import { getSecureStorage } from './secureStorage/index.js'
import {
  clearLegacyApiKeyPrefetch,
  ensureKeychainPrefetchCompleted,
  getLegacyApiKeyPrefetchResult,
} from './secureStorage/keychainPrefetch.js'
import {
  clearKeychainCache,
  getMacOsKeychainStorageServiceName,
  getUsername,
} from './secureStorage/macOsKeychainHelpers.js'
import {
  getSettings_DEPRECATED,
  getSettingsForSource,
} from './settings/settings.js'
import { createSignal } from './signal.js'
import { sleep } from './sleep.js'
import { jsonParse } from './slowOperations.js'
import { clearToolSchemaCache } from './toolSchemaCache.js'
import { getRequestProviderRoute } from './model/providerEnvScope.js'

/** Default TTL for API key helper cache in milliseconds (5 minutes) */
const DEFAULT_API_KEY_HELPER_TTL = 5 * 60 * 1000

/**
 * CCR and Claude Desktop spawn the CLI with OAuth and should never fall back
 * to the user's ~/.claude/settings.json API-key config (apiKeyHelper,
 * env.ANTHROPIC_API_KEY, env.ANTHROPIC_AUTH_TOKEN). Those settings exist for
 * the user's terminal CLI, not managed sessions. Without this guard, a user
 * who runs `claude` in their terminal with an API key sees every CCD session
 * also use that key — and fail if it's stale/wrong-org.
 */
function isManagedOAuthContext(): boolean {
  return (
    isEnvTruthy(process.env.CLAUDE_CODE_REMOTE) ||
    process.env.CLAUDE_CODE_ENTRYPOINT === 'claude-desktop'
  )
}

/** Whether we are supporting direct 1P auth. */
// this code is closely related to getAuthTokenSource
export function isAnthropicAuthEnabled(): boolean {
  // --bare: API-key-only, never OAuth.
  if (isBareMode()) return false

  // `claude ssh` remote: ANTHROPIC_UNIX_SOCKET tunnels API calls through a
  // local auth-injecting proxy. The launcher sets CLAUDE_CODE_OAUTH_TOKEN as a
  // placeholder iff the local side is a subscriber (so the remote includes the
  // oauth-2025 beta header to match what the proxy will inject). The remote's
  // ~/.claude settings (apiKeyHelper, settings.env.ANTHROPIC_API_KEY) MUST NOT
  // flip this — they'd cause a header mismatch with the proxy and a bogus
  // "invalid x-api-key" from the API. See src/ssh/sshAuthProxy.ts.
  if (process.env.ANTHROPIC_UNIX_SOCKET) {
    return !!process.env.CLAUDE_CODE_OAUTH_TOKEN
  }

  const is3P =
    isEnvTruthy(process.env.CLAUDE_CODE_USE_BEDROCK) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_VERTEX) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_FOUNDRY) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_AZURE_OPENAI)

  // Check if user has configured an external API key source
  // This allows externally-provided API keys to work (without requiring proxy configuration)
  const settings = getSettings_DEPRECATED() || {}
  const apiKeyHelper = settings.apiKeyHelper
  const hasExternalAuthToken =
    process.env.ANTHROPIC_AUTH_TOKEN ||
    apiKeyHelper ||
    process.env.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR

  // Check if API key is from an external source (not managed by /login)
  let apiKeySource: ApiKeySource = 'none'
  try {
    ;({ source: apiKeySource } = getAnthropicApiKeyWithSource({
      skipRetrievingKeyFromApiKeyHelper: true,
    }))
  } catch {
    apiKeySource = 'none'
  }
  const hasExternalApiKey =
    apiKeySource === 'ANTHROPIC_API_KEY' || apiKeySource === 'apiKeyHelper'

  // Disable Anthropic auth if:
  // 1. Using 3rd party services (Bedrock/Vertex/Foundry)
  // 2. User has an external API key (regardless of proxy configuration)
  // 3. User has an external auth token (regardless of proxy configuration)
  // this may cause issues if users have complex proxy / gateway "client-side creds" auth scenarios,
  // e.g. if they want to set X-Api-Key to a gateway key but use Anthropic OAuth for the Authorization
  // if we get reports of that, we should probably add an env var to force OAuth enablement
  const shouldDisableAuth =
    is3P ||
    (hasExternalAuthToken && !isManagedOAuthContext()) ||
    (hasExternalApiKey && !isManagedOAuthContext())

  return !shouldDisableAuth
}

/** Where the auth token is being sourced from, if any. */
// this code is closely related to isAnthropicAuthEnabled
export function getAuthTokenSource() {
  // --bare: API-key-only. apiKeyHelper (from --settings) is the only
  // bearer-token-shaped source allowed. OAuth env vars, FD tokens, and
  // keychain are ignored.
  if (isBareMode()) {
    if (getConfiguredApiKeyHelper()) {
      return { source: 'apiKeyHelper' as const, hasToken: true }
    }
    return { source: 'none' as const, hasToken: false }
  }

  if (process.env.ANTHROPIC_AUTH_TOKEN && !isManagedOAuthContext()) {
    return { source: 'ANTHROPIC_AUTH_TOKEN' as const, hasToken: true }
  }

  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    return { source: 'CLAUDE_CODE_OAUTH_TOKEN' as const, hasToken: true }
  }

  // Check for OAuth token from file descriptor (or its CCR disk fallback)
  const oauthTokenFromFd = getOAuthTokenFromFileDescriptor()
  if (oauthTokenFromFd) {
    // getOAuthTokenFromFileDescriptor has a disk fallback for CCR subprocesses
    // that can't inherit the pipe FD. Distinguish by env var presence so the
    // org-mismatch message doesn't tell the user to unset a variable that
    // doesn't exist. Call sites fall through correctly — the new source is
    // !== 'none' (cli/handlers/auth.ts → oauth_token) and not in the
    // isEnvVarToken set (auth.ts:1844 → generic re-login message).
    if (process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR) {
      return {
        source: 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR' as const,
        hasToken: true,
      }
    }
    return {
      source: 'CCR_OAUTH_TOKEN_FILE' as const,
      hasToken: true,
    }
  }

  // Check if apiKeyHelper is configured without executing it
  // This prevents security issues where arbitrary code could execute before trust is established
  const apiKeyHelper = getConfiguredApiKeyHelper()
  if (apiKeyHelper && !isManagedOAuthContext()) {
    return { source: 'apiKeyHelper' as const, hasToken: true }
  }

  const oauthTokens = getClaudeAIOAuthTokens()
  if (shouldUseClaudeAIAuth(oauthTokens?.scopes) && oauthTokens?.accessToken) {
    return { source: 'claude.ai' as const, hasToken: true }
  }

  return { source: 'none' as const, hasToken: false }
}

export type ApiKeySource =
  | 'ANTHROPIC_API_KEY'
  | 'apiKeyHelper'
  | '/login managed key'
  | 'none'

export function getAnthropicApiKey(): null | string {
  const { key } = getAnthropicApiKeyWithSource()
  return key
}

export function hasAnthropicApiKeyAuth(): boolean {
  const { key, source } = getAnthropicApiKeyWithSource({
    skipRetrievingKeyFromApiKeyHelper: true,
  })
  return key !== null && source !== 'none'
}

export function getAnthropicApiKeyWithSource(
  opts: { skipRetrievingKeyFromApiKeyHelper?: boolean } = {},
): {
  key: null | string
  source: ApiKeySource
} {
  // --bare: hermetic auth. Only ANTHROPIC_API_KEY env or apiKeyHelper from
  // the --settings flag. Never touches keychain, config file, or approval
  // lists. 3P (Bedrock/Vertex/Foundry) uses provider creds, not this path.
  if (isBareMode()) {
    if (process.env.ANTHROPIC_API_KEY) {
      return { key: process.env.ANTHROPIC_API_KEY, source: 'ANTHROPIC_API_KEY' }
    }
    if (getConfiguredApiKeyHelper()) {
      return {
        key: opts.skipRetrievingKeyFromApiKeyHelper
          ? null
          : getApiKeyFromApiKeyHelperCached(),
        source: 'apiKeyHelper',
      }
    }
    return { key: null, source: 'none' }
  }

  // On homespace, don't use ANTHROPIC_API_KEY (use Console key instead)
  // https://anthropic.slack.com/archives/C08428WSLKV/p1747331773214779
  const apiKeyEnv = isRunningOnHomespace()
    ? undefined
    : process.env.ANTHROPIC_API_KEY

  // Always check for direct environment variable when the user ran claude --print.
  // This is useful for CI, etc.
  if (preferThirdPartyAuthentication() && apiKeyEnv) {
    return {
      key: apiKeyEnv,
      source: 'ANTHROPIC_API_KEY',
    }
  }

  if (isEnvTruthy(process.env.CI) || process.env.NODE_ENV === 'test') {
    // Check for API key from file descriptor first
    const apiKeyFromFd = getApiKeyFromFileDescriptor()
    if (apiKeyFromFd) {
      return {
        key: apiKeyFromFd,
        source: 'ANTHROPIC_API_KEY',
      }
    }

    if (
      !apiKeyEnv &&
      !process.env.ANTHROPIC_AUTH_TOKEN &&
      !process.env.CLAUDE_CODE_OAUTH_TOKEN &&
      !process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR
    ) {
      throw new Error(
        'ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN env var is required',
      )
    }

    if (apiKeyEnv) {
      return {
        key: apiKeyEnv,
        source: 'ANTHROPIC_API_KEY',
      }
    }

    // OAuth token is present but this function returns API keys only
    return {
      key: null,
      source: 'none',
    }
  }
  // Check for ANTHROPIC_API_KEY before checking the apiKeyHelper or /login-managed key
  if (
    apiKeyEnv &&
    getGlobalConfig().customApiKeyResponses?.approved?.includes(
      normalizeApiKeyForConfig(apiKeyEnv),
    )
  ) {
    return {
      key: apiKeyEnv,
      source: 'ANTHROPIC_API_KEY',
    }
  }

  // Check for API key from file descriptor
  const apiKeyFromFd = getApiKeyFromFileDescriptor()
  if (apiKeyFromFd) {
    return {
      key: apiKeyFromFd,
      source: 'ANTHROPIC_API_KEY',
    }
  }

  // Check for apiKeyHelper — use sync cache, never block
  const apiKeyHelperCommand = getConfiguredApiKeyHelper()
  if (apiKeyHelperCommand) {
    if (opts.skipRetrievingKeyFromApiKeyHelper) {
      return {
        key: null,
        source: 'apiKeyHelper',
      }
    }
    // Cache may be cold (helper hasn't finished yet). Return null with
    // source='apiKeyHelper' rather than falling through to keychain —
    // apiKeyHelper must win. Callers needing a real key must await
    // getApiKeyFromApiKeyHelper() first (client.ts, useApiKeyVerification do).
    return {
      key: getApiKeyFromApiKeyHelperCached(),
      source: 'apiKeyHelper',
    }
  }

  const apiKeyFromConfigOrMacOSKeychain = getApiKeyFromConfigOrMacOSKeychain()
  if (apiKeyFromConfigOrMacOSKeychain) {
    return apiKeyFromConfigOrMacOSKeychain
  }

  return {
    key: null,
    source: 'none',
  }
}

/**
 * Get the configured apiKeyHelper from settings.
 * In bare mode, only the --settings flag source is consulted — apiKeyHelper
 * from ~/.claude/settings.json or project settings is ignored.
 */
export function getConfiguredApiKeyHelper(): string | undefined {
  if (isBareMode()) {
    return getSettingsForSource('flagSettings')?.apiKeyHelper
  }
  const mergedSettings = getSettings_DEPRECATED() || {}
  return mergedSettings.apiKeyHelper
}

/**
 * Check if the configured apiKeyHelper comes from project settings (projectSettings or localSettings)
 */
function isApiKeyHelperFromProjectOrLocalSettings(): boolean {
  const apiKeyHelper = getConfiguredApiKeyHelper()
  if (!apiKeyHelper) {
    return false
  }

  const projectSettings = getSettingsForSource('projectSettings')
  const localSettings = getSettingsForSource('localSettings')
  return (
    projectSettings?.apiKeyHelper === apiKeyHelper ||
    localSettings?.apiKeyHelper === apiKeyHelper
  )
}

/**
 * Get the configured awsAuthRefresh from settings
 */
function getConfiguredAwsAuthRefresh(): string | undefined {
  const mergedSettings = getSettings_DEPRECATED() || {}
  return mergedSettings.awsAuthRefresh
}

/**
 * Check if the configured awsAuthRefresh comes from project settings
 */
export function isAwsAuthRefreshFromProjectSettings(): boolean {
  const awsAuthRefresh = getConfiguredAwsAuthRefresh()
  if (!awsAuthRefresh) {
    return false
  }

  const projectSettings = getSettingsForSource('projectSettings')
  const localSettings = getSettingsForSource('localSettings')
  return (
    projectSettings?.awsAuthRefresh === awsAuthRefresh ||
    localSettings?.awsAuthRefresh === awsAuthRefresh
  )
}

/**
 * Get the configured awsCredentialExport from settings
 */
function getConfiguredAwsCredentialExport(): string | undefined {
  const mergedSettings = getSettings_DEPRECATED() || {}
  return mergedSettings.awsCredentialExport
}

/**
 * Check if the configured awsCredentialExport comes from project settings
 */
export function isAwsCredentialExportFromProjectSettings(): boolean {
  const awsCredentialExport = getConfiguredAwsCredentialExport()
  if (!awsCredentialExport) {
    return false
  }

  const projectSettings = getSettingsForSource('projectSettings')
  const localSettings = getSettingsForSource('localSettings')
  return (
    projectSettings?.awsCredentialExport === awsCredentialExport ||
    localSettings?.awsCredentialExport === awsCredentialExport
  )
}

/**
 * Calculate TTL in milliseconds for the API key helper cache
 * Uses CLAUDE_CODE_API_KEY_HELPER_TTL_MS env var if set and valid,
 * otherwise defaults to 5 minutes
 */
export function calculateApiKeyHelperTTL(): number {
  const envTtl = process.env.CLAUDE_CODE_API_KEY_HELPER_TTL_MS

  if (envTtl) {
    const parsed = parseInt(envTtl, 10)
    if (!Number.isNaN(parsed) && parsed >= 0) {
      return parsed
    }
    logForDebugging(
      `Found CLAUDE_CODE_API_KEY_HELPER_TTL_MS env var, but it was not a valid number. Got ${envTtl}`,
      { level: 'error' },
    )
  }

  return DEFAULT_API_KEY_HELPER_TTL
}

// Async API key helper with sync cache for non-blocking reads.
// Epoch bumps on clearApiKeyHelperCache() — orphaned executions check their
// captured epoch before touching module state so a settings-change or 401-retry
// mid-flight can't clobber the newer cache/inflight.
let _apiKeyHelperCache: { value: string; timestamp: number } | null = null
let _apiKeyHelperInflight: {
  promise: Promise<string | null>
  // Only set on cold launches (user is waiting); null for SWR background refreshes.
  startedAt: number | null
} | null = null
let _apiKeyHelperEpoch = 0

export function getApiKeyHelperElapsedMs(): number {
  const startedAt = _apiKeyHelperInflight?.startedAt
  return startedAt ? Date.now() - startedAt : 0
}

export async function getApiKeyFromApiKeyHelper(
  isNonInteractiveSession: boolean,
): Promise<string | null> {
  if (!getConfiguredApiKeyHelper()) return null
  const ttl = calculateApiKeyHelperTTL()
  if (_apiKeyHelperCache) {
    if (Date.now() - _apiKeyHelperCache.timestamp < ttl) {
      return _apiKeyHelperCache.value
    }
    // Stale — return stale value now, refresh in the background.
    // `??=` banned here by eslint no-nullish-assign-object-call (bun bug).
    if (!_apiKeyHelperInflight) {
      _apiKeyHelperInflight = {
        promise: _runAndCache(
          isNonInteractiveSession,
          false,
          _apiKeyHelperEpoch,
        ),
        startedAt: null,
      }
    }
    return _apiKeyHelperCache.value
  }
  // Cold cache — deduplicate concurrent calls
  if (_apiKeyHelperInflight) return _apiKeyHelperInflight.promise
  _apiKeyHelperInflight = {
    promise: _runAndCache(isNonInteractiveSession, true, _apiKeyHelperEpoch),
    startedAt: Date.now(),
  }
  return _apiKeyHelperInflight.promise
}

async function _runAndCache(
  isNonInteractiveSession: boolean,
  isCold: boolean,
  epoch: number,
): Promise<string | null> {
  try {
    const value = await _executeApiKeyHelper(isNonInteractiveSession)
    if (epoch !== _apiKeyHelperEpoch) return value
    if (value !== null) {
      _apiKeyHelperCache = { value, timestamp: Date.now() }
    }
    return value
  } catch (e) {
    if (epoch !== _apiKeyHelperEpoch) return ' '
    const detail = e instanceof Error ? e.message : String(e)
    // biome-ignore lint/suspicious/noConsole: user-configured script failed; must be visible without --debug
    console.error(chalk.red(`apiKeyHelper failed: ${detail}`))
    logForDebugging(`Error getting API key from apiKeyHelper: ${detail}`, {
      level: 'error',
    })
    // SWR path: a transient failure shouldn't replace a working key with
    // the ' ' sentinel — keep serving the stale value and bump timestamp
    // so we don't hammer-retry every call.
    if (!isCold && _apiKeyHelperCache && _apiKeyHelperCache.value !== ' ') {
      _apiKeyHelperCache = { ..._apiKeyHelperCache, timestamp: Date.now() }
      return _apiKeyHelperCache.value
    }
    // Cold cache or prior error — cache ' ' so callers don't fall back to OAuth
    _apiKeyHelperCache = { value: ' ', timestamp: Date.now() }
    return ' '
  } finally {
    if (epoch === _apiKeyHelperEpoch) {
      _apiKeyHelperInflight = null
    }
  }
}

async function _executeApiKeyHelper(
  isNonInteractiveSession: boolean,
): Promise<string | null> {
  const apiKeyHelper = getConfiguredApiKeyHelper()
  if (!apiKeyHelper) {
    return null
  }

  if (isApiKeyHelperFromProjectOrLocalSettings()) {
    const hasTrust = checkHasTrustDialogAccepted()
    if (!hasTrust && !isNonInteractiveSession) {
      const error = new Error(
        `Security: apiKeyHelper executed before workspace trust is confirmed. If you see this message, post in ${MACRO.FEEDBACK_CHANNEL}.`,
      )
      logAntError('apiKeyHelper invoked before trust check', error)
      logEvent('tengu_apiKeyHelper_missing_trust11', {})
      return null
    }
  }

  const result = await execa(apiKeyHelper, {
    shell: true,
    timeout: 10 * 60 * 1000,
    reject: false,
  })
  if (result.failed) {
    // reject:false — execa resolves on exit≠0/timeout, stderr is on result
    const why = result.timedOut ? 'timed out' : `exited ${result.exitCode}`
    const stderr = result.stderr?.trim()
    throw new Error(stderr ? `${why}: ${stderr}` : why)
  }
  const stdout = result.stdout?.trim()
  if (!stdout) {
    throw new Error('did not return a value')
  }
  return stdout
}

/**
 * Sync cache reader — returns the last fetched apiKeyHelper value without executing.
 * Returns stale values to match SWR semantics of the async reader.
 * Returns null only if the async fetch hasn't completed yet.
 */
export function getApiKeyFromApiKeyHelperCached(): string | null {
  return _apiKeyHelperCache?.value ?? null
}

export function clearApiKeyHelperCache(): void {
  _apiKeyHelperEpoch++
  _apiKeyHelperCache = null
  _apiKeyHelperInflight = null
}

export function prefetchApiKeyFromApiKeyHelperIfSafe(
  isNonInteractiveSession: boolean,
): void {
  // Skip if trust not yet accepted — the inner _executeApiKeyHelper check
  // would catch this too, but would fire a false-positive analytics event.
  if (
    isApiKeyHelperFromProjectOrLocalSettings() &&
    !checkHasTrustDialogAccepted()
  ) {
    return
  }
  void getApiKeyFromApiKeyHelper(isNonInteractiveSession)
}

/** Default STS credentials are one hour. We manually manage invalidation, so not too worried about this being accurate. */
const DEFAULT_AWS_STS_TTL = 60 * 60 * 1000

/**
 * Run awsAuthRefresh to perform interactive authentication (e.g., aws sso login)
 * Streams output in real-time for user visibility
 */
async function runAwsAuthRefresh(): Promise<boolean> {
  const awsAuthRefresh = getConfiguredAwsAuthRefresh()

  if (!awsAuthRefresh) {
    return false // Not configured, treat as success
  }

  // SECURITY: Check if awsAuthRefresh is from project settings
  if (isAwsAuthRefreshFromProjectSettings()) {
    // Check if trust has been established for this project
    const hasTrust = checkHasTrustDialogAccepted()
    if (!hasTrust && !getIsNonInteractiveSession()) {
      const error = new Error(
        `Security: awsAuthRefresh executed before workspace trust is confirmed. If you see this message, post in ${MACRO.FEEDBACK_CHANNEL}.`,
      )
      logAntError('awsAuthRefresh invoked before trust check', error)
      logEvent('tengu_awsAuthRefresh_missing_trust', {})
      return false
    }
  }

  try {
    logForDebugging('Fetching AWS caller identity for AWS auth refresh command')
    await checkStsCallerIdentity()
    logForDebugging(
      'Fetched AWS caller identity, skipping AWS auth refresh command',
    )
    return false
  } catch {
    // only actually do the refresh if caller-identity calls
    return refreshAwsAuth(awsAuthRefresh)
  }
}

// Timeout for AWS auth refresh command (3 minutes).
// Long enough for browser-based SSO flows, short enough to prevent indefinite hangs.
const AWS_AUTH_REFRESH_TIMEOUT_MS = 3 * 60 * 1000

export function refreshAwsAuth(awsAuthRefresh: string): Promise<boolean> {
  logForDebugging('Running AWS auth refresh command')
  // Start tracking authentication status
  const authStatusManager = AwsAuthStatusManager.getInstance()
  authStatusManager.startAuthentication()

  return new Promise(resolve => {
    const refreshProc = exec(awsAuthRefresh, {
      timeout: AWS_AUTH_REFRESH_TIMEOUT_MS,
      windowsHide: true,
    })
    refreshProc.stdout!.on('data', data => {
      const output = data.toString().trim()
      if (output) {
        // Add output to status manager for UI display
        authStatusManager.addOutput(output)
        // Also log for debugging
        logForDebugging(output, { level: 'debug' })
      }
    })

    refreshProc.stderr!.on('data', data => {
      const error = data.toString().trim()
      if (error) {
        authStatusManager.setError(error)
        logForDebugging(error, { level: 'error' })
      }
    })

    refreshProc.on('close', (code, signal) => {
      if (code === 0) {
        logForDebugging('AWS auth refresh completed successfully')
        authStatusManager.endAuthentication(true)
        void resolve(true)
      } else {
        const timedOut = signal === 'SIGTERM'
        const message = timedOut
          ? chalk.red(
              'AWS auth refresh timed out after 3 minutes. Run your auth command manually in a separate terminal.',
            )
          : chalk.red(
              'Error running awsAuthRefresh (in settings or ~/.claude.json):',
            )
        // biome-ignore lint/suspicious/noConsole:: intentional console output
        console.error(message)
        authStatusManager.endAuthentication(false)
        void resolve(false)
      }
    })
  })
}

/**
 * Run awsCredentialExport to get credentials and set environment variables
 * Expects JSON output containing AWS credentials
 */
async function getAwsCredsFromCredentialExport(): Promise<{
  accessKeyId: string
  secretAccessKey: string
  sessionToken: string
} | null> {
  const awsCredentialExport = getConfiguredAwsCredentialExport()

  if (!awsCredentialExport) {
    return null
  }

  // SECURITY: Check if awsCredentialExport is from project settings
  if (isAwsCredentialExportFromProjectSettings()) {
    // Check if trust has been established for this project
    const hasTrust = checkHasTrustDialogAccepted()
    if (!hasTrust && !getIsNonInteractiveSession()) {
      const error = new Error(
        `Security: awsCredentialExport executed before workspace trust is confirmed. If you see this message, post in ${MACRO.FEEDBACK_CHANNEL}.`,
      )
      logAntError('awsCredentialExport invoked before trust check', error)
      logEvent('tengu_awsCredentialExport_missing_trust', {})
      return null
    }
  }

  try {
    logForDebugging(
      'Fetching AWS caller identity for credential export command',
    )
    await checkStsCallerIdentity()
    logForDebugging(
      'Fetched AWS caller identity, skipping AWS credential export command',
    )
    return null
  } catch {
    // only actually do the export if caller-identity calls
    try {
      logForDebugging('Running AWS credential export command')
      const result = await execa(awsCredentialExport, {
        shell: true,
        reject: false,
      })
      if (result.exitCode !== 0 || !result.stdout) {
        throw new Error('awsCredentialExport did not return a valid value')
      }

      // Parse the JSON output from aws sts commands
      const awsOutput = jsonParse(result.stdout.trim())

      if (!isValidAwsStsOutput(awsOutput)) {
        throw new Error(
          'awsCredentialExport did not return valid AWS STS output structure',
        )
      }

      logForDebugging('AWS credentials retrieved from awsCredentialExport')
      return {
        accessKeyId: awsOutput.Credentials.AccessKeyId,
        secretAccessKey: awsOutput.Credentials.SecretAccessKey,
        sessionToken: awsOutput.Credentials.SessionToken,
      }
    } catch (e) {
      const message = chalk.red(
        'Error getting AWS credentials from awsCredentialExport (in settings or ~/.claude.json):',
      )
      if (e instanceof Error) {
        // biome-ignore lint/suspicious/noConsole:: intentional console output
        console.error(message, e.message)
      } else {
        // biome-ignore lint/suspicious/noConsole:: intentional console output
        console.error(message, e)
      }
      return null
    }
  }
}

/**
 * Refresh AWS authentication and get credentials with cache clearing
 * This combines runAwsAuthRefresh, getAwsCredsFromCredentialExport, and clearAwsIniCache
 * to ensure fresh credentials are always used
 */
export const refreshAndGetAwsCredentials = memoizeWithTTLAsync(
  async (): Promise<{
    accessKeyId: string
    secretAccessKey: string
    sessionToken: string
  } | null> => {
    // First run auth refresh if needed
    const refreshed = await runAwsAuthRefresh()

    // Get credentials from export
    const credentials = await getAwsCredsFromCredentialExport()

    // Clear AWS INI cache to ensure fresh credentials are used
    if (refreshed || credentials) {
      await clearAwsIniCache()
    }

    return credentials
  },
  DEFAULT_AWS_STS_TTL,
)

export function clearAwsCredentialsCache(): void {
  refreshAndGetAwsCredentials.cache.clear()
}

/**
 * Get the configured gcpAuthRefresh from settings
 */
function getConfiguredGcpAuthRefresh(): string | undefined {
  const mergedSettings = getSettings_DEPRECATED() || {}
  return mergedSettings.gcpAuthRefresh
}

/**
 * Check if the configured gcpAuthRefresh comes from project settings
 */
export function isGcpAuthRefreshFromProjectSettings(): boolean {
  const gcpAuthRefresh = getConfiguredGcpAuthRefresh()
  if (!gcpAuthRefresh) {
    return false
  }

  const projectSettings = getSettingsForSource('projectSettings')
  const localSettings = getSettingsForSource('localSettings')
  return (
    projectSettings?.gcpAuthRefresh === gcpAuthRefresh ||
    localSettings?.gcpAuthRefresh === gcpAuthRefresh
  )
}

/** Short timeout for the GCP credentials probe. Without this, when no local
 *  credential source exists (no ADC file, no env var), google-auth-library falls
 *  through to the GCE metadata server which hangs ~12s outside GCP. */
const GCP_CREDENTIALS_CHECK_TIMEOUT_MS = 5_000

/**
 * Check if GCP credentials are currently valid by attempting to get an access token.
 * This uses the same authentication chain that the Vertex SDK uses.
 */
export async function checkGcpCredentialsValid(): Promise<boolean> {
  try {
    // Dynamically import to avoid loading google-auth-library unnecessarily
    const { GoogleAuth } = await import('google-auth-library')
    const auth = new GoogleAuth({
      scopes: ['https://www.googleapis.com/auth/cloud-platform'],
    })
    const probe = (async () => {
      const client = await auth.getClient()
      await client.getAccessToken()
    })()
    const timeout = sleep(GCP_CREDENTIALS_CHECK_TIMEOUT_MS).then(() => {
      throw new GcpCredentialsTimeoutError('GCP credentials check timed out')
    })
    await Promise.race([probe, timeout])
    return true
  } catch {
    return false
  }
}

/** Default GCP credential TTL - 1 hour to match typical ADC token lifetime */
const DEFAULT_GCP_CREDENTIAL_TTL = 60 * 60 * 1000

/**
 * Run gcpAuthRefresh to perform interactive authentication (e.g., gcloud auth application-default login)
 * Streams output in real-time for user visibility
 */
async function runGcpAuthRefresh(): Promise<boolean> {
  const gcpAuthRefresh = getConfiguredGcpAuthRefresh()

  if (!gcpAuthRefresh) {
    return false // Not configured, treat as success
  }

  // SECURITY: Check if gcpAuthRefresh is from project settings
  if (isGcpAuthRefreshFromProjectSettings()) {
    // Check if trust has been established for this project
    // Pass true to indicate this is a dangerous feature that requires trust
    const hasTrust = checkHasTrustDialogAccepted()
    if (!hasTrust && !getIsNonInteractiveSession()) {
      const error = new Error(
        `Security: gcpAuthRefresh executed before workspace trust is confirmed. If you see this message, post in ${MACRO.FEEDBACK_CHANNEL}.`,
      )
      logAntError('gcpAuthRefresh invoked before trust check', error)
      logEvent('tengu_gcpAuthRefresh_missing_trust', {})
      return false
    }
  }

  try {
    logForDebugging('Checking GCP credentials validity for auth refresh')
    const isValid = await checkGcpCredentialsValid()
    if (isValid) {
      logForDebugging(
        'GCP credentials are valid, skipping auth refresh command',
      )
      return false
    }
  } catch {
    // Credentials check failed, proceed with refresh
  }

  return refreshGcpAuth(gcpAuthRefresh)
}

// Timeout for GCP auth refresh command (3 minutes).
// Long enough for browser-based auth flows, short enough to prevent indefinite hangs.
const GCP_AUTH_REFRESH_TIMEOUT_MS = 3 * 60 * 1000

export function refreshGcpAuth(gcpAuthRefresh: string): Promise<boolean> {
  logForDebugging('Running GCP auth refresh command')
  // Start tracking authentication status. AwsAuthStatusManager is cloud-provider-agnostic
  // despite the name — print.ts emits its updates as generic SDK 'auth_status' messages.
  const authStatusManager = AwsAuthStatusManager.getInstance()
  authStatusManager.startAuthentication()

  return new Promise(resolve => {
    const refreshProc = exec(gcpAuthRefresh, {
      timeout: GCP_AUTH_REFRESH_TIMEOUT_MS,
      windowsHide: true,
    })
    refreshProc.stdout!.on('data', data => {
      const output = data.toString().trim()
      if (output) {
        // Add output to status manager for UI display
        authStatusManager.addOutput(output)
        // Also log for debugging
        logForDebugging(output, { level: 'debug' })
      }
    })

    refreshProc.stderr!.on('data', data => {
      const error = data.toString().trim()
      if (error) {
        authStatusManager.setError(error)
        logForDebugging(error, { level: 'error' })
      }
    })

    refreshProc.on('close', (code, signal) => {
      if (code === 0) {
        logForDebugging('GCP auth refresh completed successfully')
        authStatusManager.endAuthentication(true)
        void resolve(true)
      } else {
        const timedOut = signal === 'SIGTERM'
        const message = timedOut
          ? chalk.red(
              'GCP auth refresh timed out after 3 minutes. Run your auth command manually in a separate terminal.',
            )
          : chalk.red(
              'Error running gcpAuthRefresh (in settings or ~/.claude.json):',
            )
        // biome-ignore lint/suspicious/noConsole:: intentional console output
        console.error(message)
        authStatusManager.endAuthentication(false)
        void resolve(false)
      }
    })
  })
}

/**
 * Refresh GCP authentication if needed.
 * This function checks if credentials are valid and runs the refresh command if not.
 * Memoized with TTL to avoid excessive refresh attempts.
 */
export const refreshGcpCredentialsIfNeeded = memoizeWithTTLAsync(
  async (): Promise<boolean> => {
    // Run auth refresh if needed
    const refreshed = await runGcpAuthRefresh()
    return refreshed
  },
  DEFAULT_GCP_CREDENTIAL_TTL,
)

export function clearGcpCredentialsCache(): void {
  refreshGcpCredentialsIfNeeded.cache.clear()
}

/**
 * Prefetches GCP credentials only if workspace trust has already been established.
 * This allows us to start the potentially slow GCP commands early for trusted workspaces
 * while maintaining security for untrusted ones.
 *
 * Returns void to prevent misuse - use refreshGcpCredentialsIfNeeded() to actually refresh.
 */
export function prefetchGcpCredentialsIfSafe(): void {
  // Check if gcpAuthRefresh is configured
  const gcpAuthRefresh = getConfiguredGcpAuthRefresh()

  if (!gcpAuthRefresh) {
    return
  }

  // Check if gcpAuthRefresh is from project settings
  if (isGcpAuthRefreshFromProjectSettings()) {
    // Only prefetch if trust has already been established
    const hasTrust = checkHasTrustDialogAccepted()
    if (!hasTrust && !getIsNonInteractiveSession()) {
      // Don't prefetch - wait for trust to be established first
      return
    }
  }

  // Safe to prefetch - either not from project settings or trust already established
  void refreshGcpCredentialsIfNeeded()
}

/**
 * Prefetches AWS credentials only if workspace trust has already been established.
 * This allows us to start the potentially slow AWS commands early for trusted workspaces
 * while maintaining security for untrusted ones.
 *
 * Use refreshAndGetAwsCredentials() to actually retrieve credentials.
 */
export async function prefetchAwsCredentialsAndBedRockInfoIfSafe(): Promise<void> {
  if (isEnvTruthy(process.env.CLAUDE_CODE_SKIP_BEDROCK_AUTH)) return
  // Check if either AWS command is configured
  const awsAuthRefresh = getConfiguredAwsAuthRefresh()
  const awsCredentialExport = getConfiguredAwsCredentialExport()

  if (!awsAuthRefresh && !awsCredentialExport) {
    return
  }

  // Check if either command is from project settings
  if (
    isAwsAuthRefreshFromProjectSettings() ||
    isAwsCredentialExportFromProjectSettings()
  ) {
    // Only prefetch if trust has already been established
    const hasTrust = checkHasTrustDialogAccepted()
    if (!hasTrust && !getIsNonInteractiveSession()) {
      // Don't prefetch - wait for trust to be established first
      return
    }
  }

  try {
    if (!process.env.AWS_BEARER_TOKEN_BEDROCK) {
      // A missing optional SDK says nothing about the user's credentials.
      // Do not launch a configured sign-in command just to warm the cache.
      await loadStsClient()
      await refreshAndGetAwsCredentials()
    }
    getModelStrings()
  } catch (error) {
    logForDebugging(`Skipping Bedrock prefetch: ${errorMessage(error)}`)
  }
}

/** @private Use {@link getAnthropicApiKey} or {@link getAnthropicApiKeyWithSource} */
export const getApiKeyFromConfigOrMacOSKeychain = memoize(
  (): { key: string; source: ApiKeySource } | null => {
    if (isBareMode()) return null
    // TODO: migrate to SecureStorage
    if (process.platform === 'darwin') {
      // keychainPrefetch.ts fires this read at main.tsx top-level in parallel
      // with module imports. If it completed, use that instead of spawning a
      // sync `security` subprocess here (~33ms).
      const prefetch = getLegacyApiKeyPrefetchResult()
      if (prefetch) {
        if (prefetch.stdout) {
          return { key: prefetch.stdout, source: '/login managed key' }
        }
        // Prefetch completed with no key — fall through to config, not keychain.
      } else {
        const storageServiceName = getMacOsKeychainStorageServiceName()
        try {
          const result = execaSync('security', [
            'find-generic-password', '-a', getUsername(), '-w', '-s', storageServiceName,
          ], { reject: false })
          if (result.exitCode === 0 && result.stdout) {
            return { key: result.stdout, source: '/login managed key' }
          }
        } catch (e) {
          logError(e)
        }
      }
    }

    const config = getGlobalConfig()
    if (!config.primaryApiKey) {
      return null
    }

    return { key: config.primaryApiKey, source: '/login managed key' }
  },
)

function isValidApiKey(apiKey: string): boolean {
  // Only allow alphanumeric characters, dashes, and underscores
  return /^[a-zA-Z0-9-_]+$/.test(apiKey)
}

type LoginChange = {
  account: AccountInfo | undefined
  resetFirstTokenDate?: boolean
  ownsGrant: () => boolean
  assertCurrent: (current: GlobalConfig, keychainKey?: string | null) => void
}

export async function saveApiKey(apiKey: string, login?: LoginChange): Promise<void> {
  if (!isValidApiKey(apiKey)) {
    throw new Error(
      'Invalid API key format. API key must contain only alphanumeric characters, dashes, and underscores.',
    )
  }

  await updateManagedApiKey(apiKey, login)
}

export type LoginConfig = Pick<
  GlobalConfig,
  'oauthAccount' | 'primaryApiKey' | 'customApiKeyResponses' | 'claudeCodeFirstTokenDate'
>

export function sameConfiguredLogin(current: LoginConfig, expected: LoginConfig): boolean {
  return current.primaryApiKey === expected.primaryApiKey &&
    sameOAuthAccount(current.oauthAccount, expected.oauthAccount)
}

type LoginConfigChange = {
  before: LoginConfig
  written: LoginConfig
  addedApproval?: string
}

function loginConfigFields(current: LoginConfig): LoginConfig {
  return {
    oauthAccount: current.oauthAccount,
    claudeCodeFirstTokenDate: current.claudeCodeFirstTokenDate,
    primaryApiKey: current.primaryApiKey,
    customApiKeyResponses: current.customApiKeyResponses,
  }
}

function restoreLoginConfig({ before, written, addedApproval }: LoginConfigChange, login?: LoginChange) {
  // A flush can fail after the new config became visible but before the cache
  // was updated. A later login owns its account and key, even on this failure.
  function stillOwnsWrite(current: LoginConfig) {
    // A refused write can still match the target when both logins lack a profile.
    return sameConfiguredLogin(current, written) &&
      !isDeepStrictEqual(loginConfigFields(current), before) &&
      (!login || login.ownsGrant())
  }
  if (!stillOwnsWrite(getGlobalConfig())) return
  saveGlobalConfig(current => {
    if (!stillOwnsWrite(current)) return current
    let responses = current.customApiKeyResponses
    if (isDeepStrictEqual(responses, written.customApiKeyResponses)) {
      responses = before.customApiKeyResponses
    } else if (addedApproval && responses?.approved?.includes(addedApproval)) {
      responses = {
        ...responses,
        approved: responses.approved.filter(key => key !== addedApproval),
      }
    }
    return {
      ...current,
      oauthAccount: login ? before.oauthAccount : current.oauthAccount,
      claudeCodeFirstTokenDate: login?.resetFirstTokenDate
        ? before.claudeCodeFirstTokenDate
        : current.claudeCodeFirstTokenDate,
      primaryApiKey: before.primaryApiKey,
      customApiKeyResponses: responses,
    }
  })
  const restored = getGlobalConfig()
  if (!sameConfiguredLogin(restored, before) && stillOwnsWrite(restored)) {
    throw new Error('Could not restore the previous login configuration.')
  }
}

// Publish the account and its date, fallback key and approval in one write
// while the previous keychain entry can still be restored.
async function updateManagedApiKey(apiKey: string | null, login?: LoginChange): Promise<void> {
  const normalizedKey = apiKey && normalizeApiKeyForConfig(apiKey)
  const { oauthAccount, primaryApiKey: previousKey } = getGlobalConfig()
  let restoreKeychain: (() => Promise<void>) | undefined
  let change: LoginConfigChange | undefined
  function canRestoreKeychain() {
    // The absence of a key can also belong to a newer Claude login.
    refreshGlobalConfigFromDisk()
    const previous = change?.before ?? { oauthAccount, primaryApiKey: previousKey }
    return sameConfiguredLogin(getGlobalConfig(), previous) && (!login || login.ownsGrant())
  }
  function checkKeychainOwner(previous: string | null) {
    if (!login) return
    refreshGlobalConfigFromDisk()
    login.assertCurrent(getGlobalConfig(), previous)
  }
  try {
    if (process.platform === 'darwin') await ensureKeychainPrefetchCompleted()
    restoreKeychain = await replaceApiKeyInMacOSKeychain(apiKey, checkKeychainOwner, canRestoreKeychain)
    const primaryApiKey = restoreKeychain || apiKey === null ? undefined : apiKey
    saveGlobalConfig(current => {
      login?.assertCurrent(current)
      const before = loginConfigFields(current)
      const written = { ...before, primaryApiKey }
      if (login) written.oauthAccount = login.account
      if (login?.resetFirstTokenDate) written.claudeCodeFirstTokenDate = undefined
      const approved = current.customApiKeyResponses?.approved ?? []
      const addedApproval = normalizedKey && !approved.includes(normalizedKey) ? normalizedKey : undefined
      if (addedApproval) {
        written.customApiKeyResponses = {
          ...current.customApiKeyResponses,
          approved: [...approved, addedApproval],
          rejected: current.customApiKeyResponses?.rejected ?? [],
        }
      }
      // saveGlobalConfig may retry the updater after a locked write throws.
      change ??= { before, written, addedApproval }
      return { ...current, ...written }
    })
    // The auth-loss guard may refuse a write without throwing.
    const saved = getGlobalConfig()
    if (
      !change || saved.primaryApiKey !== primaryApiKey ||
      (login?.resetFirstTokenDate && saved.claudeCodeFirstTokenDate !== undefined) ||
      (normalizedKey && !saved.customApiKeyResponses?.approved?.includes(normalizedKey)) ||
      (login && !isDeepStrictEqual(saved.oauthAccount, login.account))
    ) {
      throw new Error('Could not save the login configuration.')
    }
  } catch (error) {
    refreshGlobalConfigFromDisk()
    try {
      if (change) restoreLoginConfig(change, login)
    } finally {
      if (restoreKeychain && canRestoreKeychain()) await restoreKeychain()
    }
    throw error
  } finally {
    getApiKeyFromConfigOrMacOSKeychain.cache.clear?.()
    clearLegacyApiKeyPrefetch()
  }
  if (apiKey) {
    logEvent(restoreKeychain ? 'tengu_api_key_saved_to_keychain' : 'tengu_api_key_saved_to_config', {})
  }
}

export function isCustomApiKeyApproved(apiKey: string): boolean {
  const config = getGlobalConfig()
  const normalizedKey = normalizeApiKeyForConfig(apiKey)
  return (
    config.customApiKeyResponses?.approved?.includes(normalizedKey) ?? false
  )
}

export async function removeApiKey(login?: LoginChange): Promise<void> {
  if (login) return updateManagedApiKey(null, login)
  await maybeRemoveApiKeyFromMacOSKeychain()

  // Also remove from config instead of returning early, for older clients
  // that set keys before we supported keychain.
  saveGlobalConfig(current => ({
    ...current,
    primaryApiKey: undefined,
  }))

  // Clear memo cache
  getApiKeyFromConfigOrMacOSKeychain.cache.clear?.()
  clearLegacyApiKeyPrefetch()
}

export function clearStoredClaudeAIOAuthTokens(): {
  success: boolean
  warning?: string
} {
  try {
    const secureStorage = getSecureStorage()
    const storageData = { ...secureStorage.read() }
    delete storageData.claudeAiOauth
    const result = secureStorage.update(storageData)
    clearOAuthTokenCache()
    return result
  } catch (error) {
    logError(error)
    return { success: false, warning: 'Failed to clear stored Claude OAuth tokens' }
  }
}

async function maybeRemoveApiKeyFromMacOSKeychain(): Promise<void> {
  try {
    await maybeRemoveApiKeyFromMacOSKeychainThrows()
  } catch (e) {
    logError(e)
  }
}

// Function to store OAuth tokens in secure storage
export function saveOAuthTokensIfNeeded(tokens: OAuthTokens, expected?: OAuthTokens): {
  success: boolean
  warning?: string
} {
  if (!shouldUseClaudeAIAuth(tokens.scopes)) {
    logEvent('tengu_oauth_tokens_not_claude_ai', {})
    return { success: true }
  }

  // Skip saving inference-only tokens (they come from env vars)
  if (!tokens.refreshToken || !tokens.expiresAt) {
    logEvent('tengu_oauth_tokens_inference_only', {})
    return { success: true }
  }

  const secureStorage = getSecureStorage()
  const storageBackend =
    secureStorage.name as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS

  try {
    const storageData = secureStorage.read() || {}
    const existing = parseStoredOAuthTokens(storageData.claudeAiOauth)
    if (expected && !sameOAuthGrant(existing, expected)) {
      return { success: false, warning: 'Claude OAuth credentials changed during refresh' }
    }

    // Preserve unknown fields and cached plan information only within a grant.
    // The keychain may return its cached object, so never mutate it before update.
    const previous = expected !== undefined || existing?.refreshToken === tokens.refreshToken
      ? existing
      : null
    const claudeAiOauth = {
      ...previous,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      scopes: tokens.scopes,
      subscriptionType: tokens.subscriptionType ?? previous?.subscriptionType ?? null,
      rateLimitTier: tokens.rateLimitTier ?? previous?.rateLimitTier ?? null,
    }

    const updateStatus = secureStorage.update({ ...storageData, claudeAiOauth })

    if (updateStatus.success) {
      logEvent('tengu_oauth_tokens_saved', { storageBackend })
    } else {
      logEvent('tengu_oauth_tokens_save_failed', { storageBackend })
    }

    getClaudeAIOAuthTokens.cache?.clear?.()
    clearBetasCaches()
    clearToolSchemaCache()
    return updateStatus
  } catch (error) {
    logError(error)
    logEvent('tengu_oauth_tokens_save_exception', {
      storageBackend,
      error: errorMessage(
        error,
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return { success: false, warning: 'Failed to save OAuth tokens' }
  }
}

function readOAuthGrant(data: unknown): OAuthTokens | null {
  const tokens = parseStoredOAuthTokens(data)
  return tokens && { ...tokens, rateLimitTier: tokens.rateLimitTier ?? null }
}

export const getClaudeAIOAuthTokens = memoize((): OAuthTokens | null => {
  // --bare: API-key-only. No OAuth env tokens, no keychain, no credentials file.
  if (isBareMode()) return null

  // Check for force-set OAuth token from environment variable
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    // Return an inference-only token (unknown refresh and expiry)
    return {
      accessToken: process.env.CLAUDE_CODE_OAUTH_TOKEN,
      refreshToken: null,
      expiresAt: null,
      scopes: ['user:inference'],
      subscriptionType: null,
      rateLimitTier: null,
    }
  }

  // Check for OAuth token from file descriptor
  const oauthTokenFromFd = getOAuthTokenFromFileDescriptor()
  if (oauthTokenFromFd) {
    // Return an inference-only token (unknown refresh and expiry)
    return {
      accessToken: oauthTokenFromFd,
      refreshToken: null,
      expiresAt: null,
      scopes: ['user:inference'],
      subscriptionType: null,
      rateLimitTier: null,
    }
  }

  try {
    const secureStorage = getSecureStorage()
    const storageData = secureStorage.read()
    return readOAuthGrant(storageData?.claudeAiOauth)
  } catch (error) {
    logError(error)
    return null
  }
})

/**
 * Clears all OAuth token caches. Call this on 401 errors to ensure
 * the next token read comes from secure storage, not stale in-memory caches.
 * This handles the case where the local expiration check disagrees with the
 * server (e.g., due to clock corrections after token was issued).
 */
export function clearOAuthTokenCache(): void {
  getClaudeAIOAuthTokens.cache?.clear?.()
  clearKeychainCache()
}

let lastCredentialsMtimeMs = 0

// Cross-process staleness: another CC instance may write fresh tokens to
// disk (refresh or /login), but this process's memoize caches forever.
// Without this, terminal 1's /login fixes terminal 1; terminal 2's /login
// then revokes terminal 1 server-side, and terminal 1's memoize never
// re-reads — infinite /login regress (CC-1096, GH#24317).
async function invalidateOAuthCacheIfDiskChanged(): Promise<void> {
  try {
    const { mtimeMs } = await stat(
      join(getClaudeConfigHomeDir(), '.credentials.json'),
    )
    if (mtimeMs !== lastCredentialsMtimeMs) {
      lastCredentialsMtimeMs = mtimeMs
      clearOAuthTokenCache()
    }
  } catch {
    // ENOENT — macOS keychain path (file deleted on migration). Clear only
    // the memoize so it delegates to the keychain cache's 30s TTL instead
    // of caching forever on top. `security find-generic-password` is
    // ~15ms; bounded to once per 30s by the keychain cache.
    getClaudeAIOAuthTokens.cache?.clear?.()
  }
}

// Without a profile, a peer rotation needs a retained refresh token. A local
// exchange also knows which grant produced the new refresh token.
type OAuthRenewal = { tokens: OAuthTokens; previousRefreshToken: string }

// In-flight dedup: when N claude.ai proxy connectors hit 401 with the same
// token simultaneously (common at startup — #20930), only one should clear
// caches and re-read the keychain. Without this, each call's clearOAuthTokenCache()
// nukes readInFlight in macOsKeychainStorage and triggers a fresh spawn —
// sync spawns stacked to 800ms+ of blocked render frames.
const pending401Handlers = new Map<string, Promise<OAuthRenewal | null>>()

const desktopOAuthUpdated = createSignal()

export function onOAuthTokenEnvUpdated(): void {
  clearOAuthTokenCache()
  desktopOAuthUpdated.emit()
}

function desktopGrantId(token: string): string | undefined {
  if (process.env.CLAUDE_CODE_ENTRYPOINT !== 'claude-desktop' ||
      !isEnvTruthy(process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST) ||
      process.env.CLAUDE_CODE_OAUTH_TOKEN !== token) return undefined
  return process.env.ECHOFLOW_CLAUDE_OAUTH_GRANT_ID
}

// Check the live injection as well as the memoized grant. A stored access-only
// token or a desktop-managed grant does not get CCR's transient auth retries.
function remoteOAuthSource(token: string) {
  if (
    !token.trim() ||
    !isEnvTruthy(process.env.CLAUDE_CODE_REMOTE) ||
    process.env.CLAUDE_CODE_ENTRYPOINT === 'claude-desktop' ||
    isEnvTruthy(process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST)
  ) return
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    return process.env.CLAUDE_CODE_OAUTH_TOKEN === token ? 'env' : undefined
  }
  return getOAuthTokenFromFileDescriptor() === token ? 'fd' : undefined
}

// SDK default headers override its bearer. Bind only the credential overrides
// so unrelated tracing header updates do not change the sender.
function customAuthHeaders() {
  return process.env.ANTHROPIC_CUSTOM_HEADERS?.split('\n')
    .filter(line => /^\s*(authorization|x-api-key)\s*:/i.test(line))
    .join('\n') ?? ''
}

// Check after reading the bearer: a login can have replaced secure storage
// while still holding the shared writer lock and showing the old account.
async function isPublishedOAuthAccount(account: AccountInfo | undefined): Promise<boolean> {
  try {
    if (await lockfile.check(getClaudeConfigHomeDir())) return false
  } catch {
    return false
  }
  return await matchesStoredOAuthAccount(account) &&
    sameOAuthAccount(getGlobalConfig().oauthAccount, account)
}

/** Bind retries to the login that supplied the original request. */
export function captureOAuthRequest(opts?: {
  allowProfileAuth?: boolean
  allowDesktopRotation?: boolean
  forMcpProxy?: boolean
}) {
  // The claude.ai proxy uses the stored login even when inference uses an API key.
  const mcpProxy = opts?.forMcpProxy
  const subscriber = !mcpProxy && isClaudeAISubscriber()
  const profileAuth = opts?.allowProfileAuth && hasProfileScope()
  if (!mcpProxy && !subscriber && !profileAuth) return null
  const tokens = getClaudeAIOAuthTokens()
  if (!tokens) return null
  const mcpScope = mcpProxy && tokens.scopes.includes('user:mcp_servers')
  const { accessToken, refreshToken } = tokens
  const desktopGrant = opts?.allowDesktopRotation && desktopGrantId(accessToken)
  const remoteSource = !refreshToken && remoteOAuthSource(accessToken)
  const originalHeaders = customAuthHeaders()
  const injectedUuid = process.env.CLAUDE_CODE_ACCOUNT_UUID ?? ''
  const account = refreshToken ? getGlobalConfig().oauthAccount : undefined
  const sender = account && { ...account }

  function sameLogin() {
    if (!sameOAuthAccount(getGlobalConfig().oauthAccount, sender)) return false
    if (mcpProxy) {
      return !mcpScope || getClaudeAIOAuthTokens()?.scopes.includes('user:mcp_servers') === true
    }
    return isClaudeAISubscriber() === subscriber && (!profileAuth || hasProfileScope())
  }

  // Rebuilding a socket doesn't reject the bearer. Accept a peer rotation
  // only when the original login can still be identified.
  function isCurrentLogin() {
    if (!mcpProxy && originalHeaders !== customAuthHeaders()) return false
    const current = getClaudeAIOAuthTokens()
    if (!current) return false
    if (desktopGrant) {
      return desktopGrantId(current.accessToken) === desktopGrant &&
        (process.env.CLAUDE_CODE_ACCOUNT_UUID ?? '') === injectedUuid &&
        isClaudeAISubscriber()
    }
    if (remoteSource) {
      return !current.refreshToken && current.accessToken === accessToken &&
        remoteOAuthSource(accessToken) === remoteSource &&
        (process.env.CLAUDE_CODE_ACCOUNT_UUID ?? '') === injectedUuid &&
        isClaudeAISubscriber()
    }
    if (!refreshToken) return !current.refreshToken && current.accessToken === accessToken
    return sameLogin() && !!current.refreshToken &&
      (!!sender?.accountUuid || current.refreshToken === refreshToken)
  }

  return {
    accessToken,
    remoteInjected: Boolean(remoteSource),
    isCurrent: isCurrentLogin,
    async canRetry() {
      if (refreshToken && !(await isPublishedOAuthAccount(sender))) return false
      return isCurrentLogin()
    },
    async waitForDesktopRotation(signal?: AbortSignal) {
      if (!desktopGrant || !process.env.ECHOFLOW_DESKTOP_SERVER_URL ||
          !process.env.ECHOFLOW_SESSION_ID || desktopGrantId(accessToken) !== desktopGrant ||
          (process.env.CLAUDE_CODE_ACCOUNT_UUID ?? '') !== injectedUuid) return
      // The host starts renewal on api_retry. Allow for both its token exchange
      // (15s) and profile lookup (10s), even when the SDK backoff ends earlier.
      const updated = new AbortController()
      const unsubscribe = desktopOAuthUpdated.subscribe(() => updated.abort())
      try {
        await sleep(25_000, signal ? AbortSignal.any([signal, updated.signal]) : updated.signal)
      } finally {
        unsubscribe()
      }
    },
    async recover() {
      // A desktop child has no refresh token. Its host can deliver the
      // replacement over StructuredIO while the SDK is backing off.
      if (desktopGrant) {
        const next = process.env.CLAUDE_CODE_OAUTH_TOKEN
        if (!next || next === accessToken) return null
        const isCurrent = () => isCurrentLogin() && getClaudeAIOAuthTokens()?.accessToken === next
        return isCurrent() ? { accessToken: next, isCurrent } : null
      }
      if (!refreshToken || !sameLogin()) return null
      // With no account UUID, only the original grant can prove continuity.
      const renewed = await recoverRejectedGrant(
        accessToken,
        sender?.accountUuid ? undefined : refreshToken,
      )
      if (!renewed) return null
      return {
        accessToken: renewed.tokens.accessToken,
        isCurrent: () => sameLogin() && sameOAuthGrant(getClaudeAIOAuthTokens(), renewed.tokens),
      }
    },
  }
}

/**
 * Handle a 401 "OAuth token has expired" error from the API.
 *
 * This function forces a token refresh when the server says the token is expired,
 * even if our local expiration check disagrees (which can happen due to clock
 * issues when the token was issued).
 *
 * Safety: We compare the failed token with what's in keychain. If another tab
 * already refreshed (different token in keychain), we use that instead of
 * refreshing again. Concurrent calls with the same failedAccessToken are
 * deduplicated to a single keychain read.
 *
 * @param failedAccessToken - The access token that was rejected with 401
 * @returns true if a replacement access token is still active after renewal
 */
export async function handleOAuth401Error(
  failedAccessToken: string,
): Promise<boolean> {
  return (await recoverRejectedGrant(failedAccessToken)) !== null
}

async function recoverRejectedGrant(
  failedAccessToken: string,
  expectedRefreshToken?: string,
): Promise<OAuthRenewal | null> {
  if (!failedAccessToken.trim() || isBareMode() || hasInjectedOAuthToken()) return null
  const account = getGlobalConfig().oauthAccount
  let pending = pending401Handlers.get(failedAccessToken)
  if (!pending) {
    pending = handleOAuth401ErrorImpl(failedAccessToken, account, expectedRefreshToken).finally(() => {
      pending401Handlers.delete(failedAccessToken)
    })
    pending401Handlers.set(failedAccessToken, pending)
  }

  // A renewal may rotate only the refresh token. Only a new access token
  // can recover the rejected request, regardless of who started the renewal.
  const renewed = await pending
  if (!renewed || renewed.tokens.accessToken === failedAccessToken) return null
  // A caller joining an existing refresh may have a different snapshot.
  if (expectedRefreshToken && renewed.previousRefreshToken !== expectedRefreshToken) return null
  if (!(await isPublishedOAuthAccount(account))) return null
  return sameOAuthGrant(getClaudeAIOAuthTokens(), renewed.tokens) ? renewed : null
}

async function handleOAuth401ErrorImpl(
  failedAccessToken: string,
  account: AccountInfo | undefined,
  expectedRefreshToken?: string,
): Promise<OAuthRenewal | null> {
  const tokens = await readCurrentOAuthTokens()
  if (!tokens?.refreshToken || !shouldUseClaudeAIAuth(tokens.scopes)) return null
  if (expectedRefreshToken && tokens.refreshToken !== expectedRefreshToken) return null

  if (tokens.accessToken !== failedAccessToken) {
    const renewed = reusableRotation(tokens, failedAccessToken, account)
    if (renewed) logEvent('tengu_oauth_401_recovered_from_keychain', {})
    return renewed
  }

  // A server rejection overrides the local expiry for this grant only.
  return rotateOAuthGrantOnce(tokens, account, 0, true)
}

function hasInjectedOAuthToken(): boolean {
  return Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN || getOAuthTokenFromFileDescriptor())
}

/**
 * Reads OAuth tokens asynchronously, avoiding blocking keychain reads.
 * Delegates to the sync memoized version for env var / file descriptor tokens
 * (which don't hit the keychain), and only uses async for storage reads.
 */
export async function getClaudeAIOAuthTokensAsync(): Promise<OAuthTokens | null> {
  if (isBareMode()) return null

  // Env var and FD tokens are sync and don't hit the keychain
  if (hasInjectedOAuthToken()) return getClaudeAIOAuthTokens()

  try {
    const secureStorage = getSecureStorage()
    const storageData = await secureStorage.readAsync()
    return readOAuthGrant(storageData?.claudeAiOauth)
  } catch (error) {
    logError(error)
    return null
  }
}

// In-flight promise for deduplicating concurrent calls
let pendingRefreshCheck: Promise<boolean> | null = null

export function checkAndRefreshOAuthTokenIfNeeded(
  retryCount = 0,
  force = false,
): Promise<boolean> {
  // Deduplicate concurrent non-retry, non-force calls
  if (retryCount === 0 && !force) {
    if (pendingRefreshCheck) {
      return pendingRefreshCheck
    }

    const promise = checkAndRefreshOAuthTokenIfNeededImpl(retryCount, force)
    pendingRefreshCheck = promise.finally(() => {
      pendingRefreshCheck = null
    })
    return pendingRefreshCheck
  }

  return checkAndRefreshOAuthTokenIfNeededImpl(retryCount, force)
}

async function checkAndRefreshOAuthTokenIfNeededImpl(
  retryCount: number,
  force: boolean,
): Promise<boolean> {
  await invalidateOAuthCacheIfDiskChanged()
  const tokens = getClaudeAIOAuthTokens()
  if (!tokens?.refreshToken || !shouldUseClaudeAIAuth(tokens.scopes)) return false

  let pending = pending401Handlers.get(tokens.accessToken)
  if (!pending && !force && !isOAuthTokenExpired(tokens.expiresAt)) return false
  const account = getGlobalConfig().oauthAccount
  if (!pending) {
    const current = await readCurrentOAuthTokens()
    if (!sameOAuthGrant(current, tokens)) {
      return reusableRotation(current, tokens.accessToken, account) !== null &&
        isPublishedOAuthAccount(account)
    }
    pending = rotateOAuthGrantOnce(tokens, account, retryCount, force)
  }
  const renewed = await pending
  return renewed !== null &&
    (!force || renewed.tokens.accessToken !== tokens.accessToken) &&
    isPublishedOAuthAccount(account)
}

function readCurrentOAuthTokens(): Promise<OAuthTokens | null> {
  clearOAuthTokenCache()
  return getClaudeAIOAuthTokensAsync()
}

function reusableRotation(
  current: OAuthTokens | null,
  rejected: string,
  account: AccountInfo | undefined,
): OAuthRenewal | null {
  if (
    current?.refreshToken &&
    current.accessToken !== rejected &&
    shouldUseClaudeAIAuth(current.scopes) &&
    !isOAuthTokenExpired(current.expiresAt) &&
    sameOAuthAccount(getGlobalConfig().oauthAccount, account)
  ) return { tokens: current, previousRefreshToken: current.refreshToken }
  return null
}

// Expiry checks and 401 handlers can converge on the same single-use refresh
// token. Keep the original grant across lock retries, even after another login.
const pendingRotations = new Map<string, Promise<OAuthRenewal | null>>()

function rotateOAuthGrantOnce(
  tokens: OAuthTokens,
  account: AccountInfo | undefined,
  retryCount: number,
  force: boolean,
): Promise<OAuthRenewal | null> {
  const pending = pendingRotations.get(tokens.accessToken)
  if (pending) return pending
  const rotation = rotateOAuthGrant(tokens, account, retryCount, force).finally(() => {
    pendingRotations.delete(tokens.accessToken)
  })
  pendingRotations.set(tokens.accessToken, rotation)
  return rotation
}

async function rotateOAuthGrant(
  tokens: OAuthTokens,
  account: AccountInfo | undefined,
  retryCount: number,
  force: boolean,
): Promise<OAuthRenewal | null> {
  const maxRetries = 5
  const claudeDir = getClaudeConfigHomeDir()
  try {
    await mkdir(claudeDir, { recursive: true })
    logEvent('tengu_oauth_token_refresh_lock_acquiring', {})
    return await lockfile.withLease(
      onCompromised => lockfile.lock(claudeDir, { onCompromised }),
      async lease => {
        logEvent('tengu_oauth_token_refresh_lock_acquired', {})
        const current = await readCurrentOAuthTokens()
        if (
          !(await matchesStoredOAuthAccount(account)) ||
          !sameOAuthAccount(getGlobalConfig().oauthAccount, account)
        ) return null
        if (!current?.refreshToken || !sameOAuthGrant(current, tokens)) {
          logEvent('tengu_oauth_token_refresh_race_resolved', {})
          return reusableRotation(current, tokens.accessToken, account)
        }

        lease.assertHeld()
        logEvent('tengu_oauth_token_refresh_starting', {})
        // Omit scopes so older Claude grants can acquire newly supported scopes.
        const refreshed = await refreshOAuthToken(current.refreshToken, {
          existingTokens: current,
        })
        if (
          !(await matchesStoredOAuthAccount(account)) ||
          isBareMode() ||
          hasInjectedOAuthToken() ||
          !sameOAuthAccount(getGlobalConfig().oauthAccount, account) ||
          (force && refreshed.accessToken === tokens.accessToken &&
            refreshed.refreshToken === tokens.refreshToken) ||
          !shouldUseClaudeAIAuth(refreshed.scopes) ||
          !refreshed.refreshToken ||
          !refreshed.expiresAt ||
          refreshed.expiresAt <= Date.now()
        ) return null

        // Re-read even on macOS. saveOAuthTokensIfNeeded compares and writes
        // the same snapshot synchronously, without yielding to a login/logout.
        clearOAuthTokenCache()
        lease.assertHeld()
        if (!saveOAuthTokensIfNeeded(refreshed, current).success) return null
        // A fallback write may succeed while an older keychain entry still
        // wins reads. Only retry a request using a visible replacement.
        const stored = await readCurrentOAuthTokens()
        if (
          !stored || !sameOAuthGrant(stored, refreshed) ||
          !sameOAuthAccount(getGlobalConfig().oauthAccount, account)
        ) return null
        lease.assertHeld()
        if (refreshed.profile) updateRefreshedProfile(refreshed.profile)
        return { tokens: stored, previousRefreshToken: current.refreshToken }
      },
    )
  } catch (error) {
    if (getErrnoCode(error) === 'ELOCKED') {
      if (retryCount >= maxRetries) {
        logEvent('tengu_oauth_token_refresh_lock_retry_limit_reached', { maxRetries })
        return null
      }
      logEvent('tengu_oauth_token_refresh_lock_retry', { retryCount: retryCount + 1 })
      await sleep(1000 + Math.random() * 1000)
      const current = await readCurrentOAuthTokens()
      if (!sameOAuthGrant(current, tokens)) {
        return reusableRotation(current, tokens.accessToken, account)
      }
      return rotateOAuthGrant(tokens, account, retryCount + 1, force)
    }
    logError(error)
    const current = await readCurrentOAuthTokens()
    const renewed = reusableRotation(current, tokens.accessToken, account)
    if (renewed) logEvent('tengu_oauth_token_refresh_race_recovered', {})
    return renewed
  }
}

function updateRefreshedProfile({ account, organization }: OAuthProfileResponse): void {
  saveGlobalConfig(current => {
    const previous = current.oauthAccount
    if (
      !previous ||
      previous.accountUuid !== account.uuid ||
      (previous.organizationUuid && previous.organizationUuid !== organization.uuid)
    ) return current

    return {
      ...current,
      oauthAccount: {
        ...previous,
        displayName: account.display_name || previous.displayName,
        accountCreatedAt: account.created_at ?? previous.accountCreatedAt,
        hasExtraUsageEnabled: organization.has_extra_usage_enabled ?? previous.hasExtraUsageEnabled,
        billingType: organization.billing_type ?? previous.billingType,
        subscriptionCreatedAt: organization.subscription_created_at ?? previous.subscriptionCreatedAt,
      },
    }
  })
}

export function isClaudeAISubscriber(): boolean {
  // An Agent's request routed to a saved API provider never rides the Claude
  // subscription, so subscriber-only request shapes must not reach it.
  if (getRequestProviderRoute()) return false
  let anthropicAuthEnabled = false
  try {
    anthropicAuthEnabled = isAnthropicAuthEnabled()
  } catch {
    anthropicAuthEnabled = false
  }

  if (!anthropicAuthEnabled) {
    return false
  }

  return shouldUseClaudeAIAuth(getClaudeAIOAuthTokens()?.scopes)
}

/**
 * Check if the current OAuth token has the user:profile scope.
 *
 * Real /login tokens always include this scope. Env-var and file-descriptor
 * tokens (service keys) hardcode scopes to ['user:inference'] only. Use this
 * to gate calls to profile-scoped endpoints so service key sessions don't
 * generate 403 storms against /api/oauth/profile, bootstrap, etc.
 */
export function hasProfileScope(): boolean {
  return (
    getClaudeAIOAuthTokens()?.scopes?.includes(CLAUDE_AI_PROFILE_SCOPE) ?? false
  )
}

export function is1PApiCustomer(): boolean {
  // 1P API customers are users who are NOT:
  // 1. Claude.ai subscribers (Max, Pro, Enterprise, Team)
  // 2. Vertex AI users
  // 3. AWS Bedrock users
  // 4. Foundry users

  // Exclude Vertex, Bedrock, and Foundry customers
  if (
    isEnvTruthy(process.env.CLAUDE_CODE_USE_BEDROCK) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_VERTEX) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_FOUNDRY) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_AZURE_OPENAI)
  ) {
    return false
  }

  if (!isFirstPartyAnthropicBaseUrl()) {
    return false
  }

  // Exclude Claude.ai subscribers
  if (isClaudeAISubscriber()) {
    return false
  }

  // Everyone else is an API customer (OAuth API customers, direct API key users, etc.)
  return true
}

/**
 * Gets OAuth account information when Anthropic auth is enabled.
 * Returns undefined when using external API keys or third-party services.
 */
export function getOauthAccountInfo(): AccountInfo | undefined {
  return isAnthropicAuthEnabled() ? getGlobalConfig().oauthAccount : undefined
}

/**
 * Account UUID reported in request metadata (`metadata.user_id`).
 *
 * A host that owns the OAuth token (the desktop server) injects it as
 * CLAUDE_CODE_ACCOUNT_UUID. That takes precedence over `oauthAccount`: a token
 * delivered through CLAUDE_CODE_OAUTH_TOKEN has no profile scope, so the CLI
 * never populates `oauthAccount` itself, and the config file may describe a
 * different account (for example the one a terminal CLI is logged in to).
 */
export function getOauthAccountUuid(): string {
  if (!isAnthropicAuthEnabled()) return ''
  const injected = process.env.CLAUDE_CODE_ACCOUNT_UUID?.trim()
  if (injected) return injected
  if (isManagedOAuthContext() && process.env.CLAUDE_CODE_OAUTH_TOKEN) return ''
  return getGlobalConfig().oauthAccount?.accountUuid ?? ''
}

/**
 * Checks if overage/extra usage provisioning is allowed for this organization.
 * This mirrors the logic in apps/claude-ai `useIsOverageProvisioningAllowed` hook as closely as possible.
 */
export function isOverageProvisioningAllowed(): boolean {
  const accountInfo = getOauthAccountInfo()
  const billingType = accountInfo?.billingType

  // Must be a Claude subscriber with a supported subscription type
  if (!isClaudeAISubscriber() || !billingType) {
    return false
  }

  // only allow Stripe and mobile billing types to purchase extra usage
  if (
    billingType !== 'stripe_subscription' &&
    billingType !== 'stripe_subscription_contracted' &&
    billingType !== 'apple_subscription' &&
    billingType !== 'google_play_subscription'
  ) {
    return false
  }

  return true
}

// Returns whether the user has Opus access at all, regardless of whether they
// are a subscriber or PayG.
export function hasOpusAccess(): boolean {
  const subscriptionType = getSubscriptionType()

  return (
    subscriptionType === 'max' ||
    subscriptionType === 'enterprise' ||
    subscriptionType === 'team' ||
    subscriptionType === 'pro' ||
    // subscriptionType === null covers both API users and the case where
    // subscribers do not have subscription type populated. For those
    // subscribers, when in doubt, we should not limit their access to Opus.
    subscriptionType === null
  )
}

export function getSubscriptionType(): SubscriptionType | null {
  // Check for mock subscription type first (ANT-only testing)
  if (shouldUseMockSubscription()) {
    return getMockSubscriptionType()
  }

  if (!isAnthropicAuthEnabled()) {
    return null
  }
  const oauthTokens = getClaudeAIOAuthTokens()
  if (!oauthTokens) {
    return null
  }

  return oauthTokens.subscriptionType ?? null
}

export function isMaxSubscriber(): boolean {
  return getSubscriptionType() === 'max'
}

export function isTeamSubscriber(): boolean {
  return getSubscriptionType() === 'team'
}

export function isTeamPremiumSubscriber(): boolean {
  return (
    getSubscriptionType() === 'team' &&
    getRateLimitTier() === 'default_claude_max_5x'
  )
}

export function isEnterpriseSubscriber(): boolean {
  return getSubscriptionType() === 'enterprise'
}

export function isProSubscriber(): boolean {
  return getSubscriptionType() === 'pro'
}

export function getRateLimitTier(): string | null {
  if (!isAnthropicAuthEnabled()) {
    return null
  }
  const oauthTokens = getClaudeAIOAuthTokens()
  if (!oauthTokens) {
    return null
  }

  return oauthTokens.rateLimitTier ?? null
}

export function getSubscriptionName(): string {
  const subscriptionType = getSubscriptionType()

  switch (subscriptionType) {
    case 'enterprise':
      return 'Claude Enterprise'
    case 'team':
      return 'Claude Team'
    case 'max':
      return 'Claude Max'
    case 'pro':
      return 'Claude Pro'
    default:
      return 'Claude API'
  }
}

/** Check if using third-party services (Bedrock or Vertex or Foundry) */
export function isUsing3PServices(): boolean {
  return !!(
    isEnvTruthy(process.env.CLAUDE_CODE_USE_BEDROCK) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_VERTEX) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_FOUNDRY) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_AZURE_OPENAI)
  )
}

/**
 * Get the configured otelHeadersHelper from settings
 */
function getConfiguredOtelHeadersHelper(): string | undefined {
  const mergedSettings = getSettings_DEPRECATED() || {}
  return mergedSettings.otelHeadersHelper
}

/**
 * Check if the configured otelHeadersHelper comes from project settings (projectSettings or localSettings)
 */
export function isOtelHeadersHelperFromProjectOrLocalSettings(): boolean {
  const otelHeadersHelper = getConfiguredOtelHeadersHelper()
  if (!otelHeadersHelper) {
    return false
  }

  const projectSettings = getSettingsForSource('projectSettings')
  const localSettings = getSettingsForSource('localSettings')
  return (
    projectSettings?.otelHeadersHelper === otelHeadersHelper ||
    localSettings?.otelHeadersHelper === otelHeadersHelper
  )
}

// Cache for debouncing otelHeadersHelper calls
let cachedOtelHeaders: Record<string, string> | null = null
let cachedOtelHeadersTimestamp = 0
const DEFAULT_OTEL_HEADERS_DEBOUNCE_MS = 29 * 60 * 1000 // 29 minutes

export function getOtelHeadersFromHelper(): Record<string, string> {
  const otelHeadersHelper = getConfiguredOtelHeadersHelper()

  if (!otelHeadersHelper) {
    return {}
  }

  // Return cached headers if still valid (debounce)
  const debounceMs = parseInt(
    process.env.CLAUDE_CODE_OTEL_HEADERS_HELPER_DEBOUNCE_MS ||
      DEFAULT_OTEL_HEADERS_DEBOUNCE_MS.toString(),
  )
  if (
    cachedOtelHeaders &&
    Date.now() - cachedOtelHeadersTimestamp < debounceMs
  ) {
    return cachedOtelHeaders
  }

  if (isOtelHeadersHelperFromProjectOrLocalSettings()) {
    // Check if trust has been established for this project
    const hasTrust = checkHasTrustDialogAccepted()
    if (!hasTrust) {
      return {}
    }
  }

  try {
    const result = execSyncWithDefaults_DEPRECATED(otelHeadersHelper, {
      timeout: 30000, // 30 seconds - allows for auth service latency
    })
      ?.toString()
      .trim()
    if (!result) {
      throw new Error('otelHeadersHelper did not return a valid value')
    }

    const headers = jsonParse(result)
    if (
      typeof headers !== 'object' ||
      headers === null ||
      Array.isArray(headers)
    ) {
      throw new Error(
        'otelHeadersHelper must return a JSON object with string key-value pairs',
      )
    }

    // Validate all values are strings
    for (const [key, value] of Object.entries(headers)) {
      if (typeof value !== 'string') {
        throw new Error(
          `otelHeadersHelper returned non-string value for key "${key}": ${typeof value}`,
        )
      }
    }

    // Cache the result
    cachedOtelHeaders = headers as Record<string, string>
    cachedOtelHeadersTimestamp = Date.now()

    return cachedOtelHeaders
  } catch (error) {
    logError(
      new Error(
        `Error getting OpenTelemetry headers from otelHeadersHelper (in settings): ${errorMessage(error)}`,
      ),
    )
    throw error
  }
}

function isConsumerPlan(plan: SubscriptionType): plan is 'max' | 'pro' {
  return plan === 'max' || plan === 'pro'
}

export function isConsumerSubscriber(): boolean {
  const subscriptionType = getSubscriptionType()
  return (
    isClaudeAISubscriber() &&
    subscriptionType !== null &&
    isConsumerPlan(subscriptionType)
  )
}

export type UserAccountInfo = {
  provider?: 'anthropic' | 'openai'
  subscription?: string
  tokenSource?: string
  apiKeySource?: ApiKeySource
  organization?: string
  email?: string
  accountId?: string
}

export function getOpenAISubscriptionName(): string {
  return 'ChatGPT Pro/Plus'
}

export function getOpenAIAuthOverrideWarning(): string | null {
  if (isUsing3PServices()) {
    return 'OpenAI login is saved, but this shell is configured for a third-party provider.'
  }

  const { source: authTokenSource } = getAuthTokenSource()
  if (authTokenSource !== 'none') {
    return `OpenAI login is saved, but this shell is still using ${authTokenSource} for Anthropic-compatible auth.`
  }

  const { source: apiKeySource } = getAnthropicApiKeyWithSource({
    skipRetrievingKeyFromApiKeyHelper: true,
  })
  if (apiKeySource !== 'none') {
    return `OpenAI login is saved, but this shell is still using ${apiKeySource} for Anthropic-compatible auth.`
  }

  return null
}

export function hasOpenAIAuthLogin(): boolean {
  const openaiTokens = getOpenAIOAuthTokens()
  return !!openaiTokens?.refreshToken && !isUsing3PServices()
}

export function isOpenAIAuthActive(): boolean {
  return getOpenAIAccountInformationIfActive() !== undefined
}

function getOpenAIAccountInformationIfActive(input?: {
  authTokenSource?: ReturnType<typeof getAuthTokenSource>['source']
  apiKeySource?: ApiKeySource
}): UserAccountInfo | undefined {
  const openaiTokens = getOpenAIOAuthTokens()
  if (!openaiTokens?.refreshToken || isUsing3PServices()) {
    return undefined
  }

  const authTokenSource = input?.authTokenSource ?? getAuthTokenSource().source
  const apiKeySource =
    input?.apiKeySource ?? getAnthropicApiKeyWithSource().source

  if (authTokenSource !== 'none' || apiKeySource !== 'none') {
    return undefined
  }

  return {
    provider: 'openai',
    subscription: getOpenAISubscriptionName(),
    tokenSource: 'OpenAI OAuth',
    email: openaiTokens.email,
    accountId: openaiTokens.accountId,
  }
}

export function getAccountInformation() {
  const apiProvider = getAPIProvider()
  // Only provide account info for first-party Anthropic API
  if (apiProvider !== 'firstParty') {
    return undefined
  }
  const { source: authTokenSource } = getAuthTokenSource()
  const { key: apiKey, source: apiKeySource } = getAnthropicApiKeyWithSource()
  const openAIAccountInfo = getOpenAIAccountInformationIfActive({
    authTokenSource,
    apiKeySource,
  })
  if (openAIAccountInfo) {
    return openAIAccountInfo
  }

  const accountInfo: UserAccountInfo = {}
  accountInfo.provider = 'anthropic'
  if (
    authTokenSource === 'CLAUDE_CODE_OAUTH_TOKEN' ||
    authTokenSource === 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR'
  ) {
    accountInfo.tokenSource = authTokenSource
  } else if (isClaudeAISubscriber()) {
    accountInfo.subscription = getSubscriptionName()
  } else {
    accountInfo.tokenSource = authTokenSource
  }
  if (apiKey) {
    accountInfo.apiKeySource = apiKeySource
  }

  // We don't know the organization if we're relying on an external API key or auth token
  if (
    authTokenSource === 'claude.ai' ||
    apiKeySource === '/login managed key'
  ) {
    // Get organization name from OAuth account info
    const orgName = getOauthAccountInfo()?.organizationName
    if (orgName) {
      accountInfo.organization = orgName
    }
  }
  const email = getOauthAccountInfo()?.emailAddress
  if (
    (authTokenSource === 'claude.ai' ||
      apiKeySource === '/login managed key') &&
    email
  ) {
    accountInfo.email = email
  }
  return accountInfo
}

/**
 * Result of org validation — either success or a descriptive error.
 */
export type OrgValidationResult =
  | { valid: true; message?: never }
  | { valid: false; message: string }

/**
 * Validate that the active OAuth token belongs to the organization required
 * by `forceLoginOrgUUID` in managed settings. Returns a result object
 * rather than throwing so callers can choose how to surface the error.
 *
 * Fails closed: if `forceLoginOrgUUID` is set and we cannot determine the
 * token's org (network error, missing profile data), validation fails.
 */
export async function validateForceLoginOrg(): Promise<OrgValidationResult> {
  // `claude ssh` remote: real auth lives on the local machine and is injected
  // by the proxy. The placeholder token can't be validated against the profile
  // endpoint. The local side already ran this check before establishing the session.
  if (process.env.ANTHROPIC_UNIX_SOCKET) {
    return { valid: true }
  }

  if (!isAnthropicAuthEnabled()) {
    return { valid: true }
  }

  const requiredOrgUuid =
    getSettingsForSource('policySettings')?.forceLoginOrgUUID
  if (!requiredOrgUuid) {
    return { valid: true }
  }

  // Ensure the access token is fresh before hitting the profile endpoint.
  // No-op for env-var tokens (refreshToken is null).
  await checkAndRefreshOAuthTokenIfNeeded()

  const tokens = getClaudeAIOAuthTokens()
  if (!tokens) {
    return { valid: true }
  }

  // Always fetch the authoritative org UUID from the profile endpoint.
  // Even keychain-sourced tokens verify server-side: the cached org UUID
  // in ~/.claude.json is user-writable and cannot be trusted.
  const { source } = getAuthTokenSource()
  const isEnvVarToken =
    source === 'CLAUDE_CODE_OAUTH_TOKEN' ||
    source === 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR'

  const profile = await getOauthProfileFromOauthToken(tokens.accessToken)
  if (!profile) {
    // Fail closed — we can't verify the org
    return {
      valid: false,
      message:
        `Unable to verify organization for the current authentication token.\n` +
        `This machine requires organization ${requiredOrgUuid} but the profile could not be fetched.\n` +
        `This may be a network error, or the token may lack the user:profile scope required for\n` +
        `verification (tokens from 'claude setup-token' do not include this scope).\n` +
        `Try again, or obtain a full-scope token via 'claude auth login'.`,
    }
  }

  const tokenOrgUuid = profile.organization.uuid
  if (tokenOrgUuid === requiredOrgUuid) {
    return { valid: true }
  }

  if (isEnvVarToken) {
    const envVarName =
      source === 'CLAUDE_CODE_OAUTH_TOKEN'
        ? 'CLAUDE_CODE_OAUTH_TOKEN'
        : 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR'
    return {
      valid: false,
      message:
        `The ${envVarName} environment variable provides a token for a\n` +
        `different organization than required by this machine's managed settings.\n\n` +
        `Required organization: ${requiredOrgUuid}\n` +
        `Token organization:   ${tokenOrgUuid}\n\n` +
        `Remove the environment variable or obtain a token for the correct organization.`,
    }
  }

  return {
    valid: false,
    message:
      `Your authentication token belongs to organization ${tokenOrgUuid},\n` +
      `but this machine requires organization ${requiredOrgUuid}.\n\n` +
      `Please log in with the correct organization: claude auth login`,
  }
}

class GcpCredentialsTimeoutError extends Error {}
