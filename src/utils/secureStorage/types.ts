import type { OAuthDiscoveryState } from '@modelcontextprotocol/sdk/client/auth.js'
import type { RateLimitTier, StoredOAuthTokens } from '../../services/oauth/types.js'
import type { OpenAIOAuthTokens } from '../../services/openaiAuth/types.js'

// Older records can contain just the access token. The Claude reader
// normalizes the remaining fields before exposing a grant to callers.
type ClaudeOAuthEntry = Pick<StoredOAuthTokens, 'accessToken'> &
  Partial<Omit<StoredOAuthTokens, 'accessToken'>> & {
    rateLimitTier?: RateLimitTier | null
    [field: string]: unknown
  }

export type McpOAuthEntry = Readonly<{
  serverName: string
  serverUrl: string
  // Registration and discovery can precede a grant (empty token, expiry 0).
  accessToken: string
  expiresAt: number
  refreshToken?: string
  tokenIssuer?: string
  scope?: string
  clientId?: string
  clientSecret?: string
  clientIssuer?: string
  stepUpScope?: string
  discoveryState?: OAuthDiscoveryState & Record<string, unknown>
  [field: string]: unknown
}>

export type McpOAuthClientConfig = {
  readonly clientSecret?: string
  readonly [field: string]: unknown
}

export type SecureStorageData = {
  claudeAiOauth?: ClaudeOAuthEntry
  openaiCodexOauth?: OpenAIOAuthTokens & Record<string, unknown>
  mcpOAuth?: Readonly<Record<string, McpOAuthEntry>>
  mcpOAuthClientConfig?: Readonly<Record<string, McpOAuthClientConfig>>
  mcpXaaIdp?: Record<string, {
    idToken: string
    expiresAt: number
    [field: string]: unknown
  }>
  mcpXaaIdpConfig?: Record<string, {
    clientSecret: string
    [field: string]: unknown
  }>
  trustedDeviceToken?: string
  // Each plugin slot is validated and decoded by pluginConfigStorage.
  pluginSecrets?: Record<string, unknown>
  [field: string]: unknown
}

export interface SecureStorage {
  name: string
  read(): SecureStorageData | null
  readAsync(): Promise<SecureStorageData | null>
  update(data: SecureStorageData): { success: boolean; warning?: string }
  delete(): boolean
}
