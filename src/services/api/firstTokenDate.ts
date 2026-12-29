import axios from 'axios'
import { z } from 'zod/v4'
import { getOauthConfig } from '../../constants/oauth.js'
import {
  clearOAuthTokenCache,
  getClaudeAIOAuthTokens,
  isClaudeAISubscriber,
  sameConfiguredLogin,
} from '../../utils/auth.js'
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js'
import { getAuthHeaders } from '../../utils/http.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { logError } from '../../utils/log.js'
import { getClaudeCodeUserAgent } from '../../utils/userAgent.js'
import { isOAuthTokenExpired } from '../oauth/client.js'
import { sameOAuthGrant, type StoredOAuthTokens } from '../oauth/types.js'

const firstTokenDateResponse = lazySchema(() =>
  z.object({
    first_token_date: z.union([z.iso.date(), z.iso.datetime({ offset: true })]).nullable(),
  }),
)

/**
 * Fetch the user's first Claude Code token date and store in config.
 * This is called after successful login to cache when they started using Claude Code.
 */
export async function fetchAndStoreClaudeCodeFirstTokenDate(
  expectedGrant?: StoredOAuthTokens,
  assertCurrentLogin?: () => void,
): Promise<void> {
  try {
    const { claudeCodeFirstTokenDate, oauthAccount, primaryApiKey } = getGlobalConfig()
    if (claudeCodeFirstTokenDate !== undefined) return
    const login = { oauthAccount: oauthAccount && { ...oauthAccount }, primaryApiKey }
    const grant = getClaudeAIOAuthTokens()
    if (
      !grant || isOAuthTokenExpired(grant.expiresAt) ||
      (expectedGrant && !sameOAuthGrant(grant, expectedGrant))
    ) return

    const authHeaders = getAuthHeaders()
    if (authHeaders.error) {
      logError(new Error(`Failed to get auth headers: ${authHeaders.error}`))
      return
    }
    if (authHeaders.headers.Authorization !== `Bearer ${grant.accessToken}`) return

    const oauthConfig = getOauthConfig()
    const url = `${oauthConfig.BASE_API_URL}/api/organization/claude_code_first_token_date`

    const response = await axios.get<unknown>(url, {
      headers: {
        ...authHeaders.headers,
        'User-Agent': getClaudeCodeUserAgent(),
      },
      timeout: 10000,
    })

    const result = firstTokenDateResponse().safeParse(response.data)
    if (!result.success) {
      logError(new Error('Received invalid first_token_date from API'))
      return
    }

    assertCurrentLogin?.()
    saveGlobalConfig(current => {
      // A peer may have populated the date (including null) or switched
      // accounts since the request started. The updater sees the latest file.
      if (
        current.claudeCodeFirstTokenDate !== undefined ||
        !sameConfiguredLogin(current, login) ||
        isOAuthTokenExpired(grant.expiresAt)
      ) return current
      clearOAuthTokenCache()
      if (!sameOAuthGrant(getClaudeAIOAuthTokens(), grant) || !isClaudeAISubscriber()) return current
      return { ...current, claudeCodeFirstTokenDate: result.data.first_token_date }
    })
  } catch (error) {
    logError(error)
  }
}
