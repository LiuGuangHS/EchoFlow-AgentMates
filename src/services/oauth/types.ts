import { z } from 'zod/v4'
import { lazySchema } from '../../utils/lazySchema.js'

export type BillingType = string
export type RateLimitTier = string

const subscriptionTypes = ['max', 'pro', 'enterprise', 'team'] as const
export type SubscriptionType = (typeof subscriptionTypes)[number]

// Both stores predate the subscription fields. Accept missing fields without
// treating an invalid expiry as an indefinitely valid credential.
const storedTokensSchema = lazySchema(() =>
  z.looseObject({
    accessToken: z.string().trim().min(1),
    // Legacy stores also used an empty string for a non-refreshable grant.
    refreshToken: z.string().trim()
      .transform(token => token || null)
      .nullable()
      .default(null),
    expiresAt: z.number().nullable().default(null),
    scopes: z.array(z.string()).default([]),
    subscriptionType: z.enum(subscriptionTypes).nullable().catch(null).default(null),
    rateLimitTier: z.string().nullish(),
  }),
)

export type StoredOAuthTokens = {
  accessToken: string
  refreshToken: string | null
  expiresAt: number | null
  scopes: string[]
  subscriptionType: SubscriptionType | null
}

export function parseStoredOAuthTokens(
  value: unknown,
): (StoredOAuthTokens & { rateLimitTier?: RateLimitTier | null }) | null {
  const parsed = storedTokensSchema().safeParse(value)
  return parsed.success ? parsed.data : null
}

export function sameOAuthGrant(
  current: StoredOAuthTokens | null,
  expected: StoredOAuthTokens,
): boolean {
  return current?.accessToken === expected.accessToken &&
    current.refreshToken === expected.refreshToken &&
    current.expiresAt === expected.expiresAt &&
    current.scopes.length === expected.scopes.length &&
    current.scopes.every((scope, index) => scope === expected.scopes[index])
}

// Profile and tokenAccount are login context, never part of the stored grant.
export type OAuthTokens = StoredOAuthTokens & {
  rateLimitTier: RateLimitTier | null
  profile?: OAuthProfileResponse
  tokenAccount?: {
    uuid: string
    emailAddress: string
    organizationUuid?: string
  }
}

const exchangeSchema = lazySchema(() =>
  z.object({
    access_token: z.string().trim().min(1),
    refresh_token: z.string().trim().min(1).nullish(),
    expires_in: z.int().positive().refine(seconds =>
      Number.isSafeInteger(Date.now() + seconds * 1000),
    ),
    scope: z.string().trim().min(1),
    account: z.object({ uuid: z.string().min(1), email_address: z.string() }).nullish(),
    organization: z.object({ uuid: z.string().min(1) }).nullish(),
  }),
)

export type OAuthTokenExchangeResponse = z.infer<ReturnType<typeof exchangeSchema>>

export function parseOAuthTokenResponse(
  value: unknown,
  previousScopes?: string[],
): OAuthTokenExchangeResponse {
  // Only a refresh can omit unchanged scopes. Never infer a grant from the
  // default scopes we requested, or override an explicit scope response.
  if (
    previousScopes?.length &&
    typeof value === 'object' &&
    value !== null &&
    !('scope' in value)
  ) {
    value = { ...value, scope: previousScopes.join(' ') }
  }
  const result = exchangeSchema().safeParse(value)
  if (!result.success) throw new Error('Invalid OAuth token response')
  return result.data
}

// /api/claude_cli_profile reports subscription flags for an API-key account.
export type ApiKeyProfileResponse = {
  account: {
    has_claude_max: boolean
    has_claude_pro: boolean
  }
}

export const oauthProfileSchema = lazySchema(() =>
  z.object({
    account: z.object({
      uuid: z.string().min(1),
      email: z.string(),
      display_name: z.string().nullish(),
      created_at: z.string().nullish().transform(date => date ?? undefined),
    }),
    organization: z.object({
      uuid: z.string().min(1),
      organization_type: z.string().nullish(),
      rate_limit_tier: z.string().nullish(),
      has_extra_usage_enabled: z.boolean().nullish(),
      billing_type: z.string().nullish(),
      subscription_created_at: z.string().nullish(),
    }),
  }),
)

export type OAuthProfileResponse = z.infer<ReturnType<typeof oauthProfileSchema>>

export type OAuthLoginProfile = {
  subscriptionType: SubscriptionType | null
  rateLimitTier?: RateLimitTier | null
  rawProfile?: OAuthProfileResponse
}

export type UserRolesResponse = {
  organization_role: string | null
  workspace_role: string | null
  organization_name: string | null
}

export type ReferralCampaign = string
export type ReferrerRewardInfo = {
  currency: string
  amount_minor_units: number
}

export type ReferralEligibilityResponse = {
  eligible: boolean
  remaining_passes?: number | null
  referrer_reward?: ReferrerRewardInfo | null
  referral_code_details?: {
    referral_link: string
    campaign: ReferralCampaign
  } | null
}

export type ReferralRedemptionsResponse = {
  limit: number
  redemptions: Array<Record<string, unknown> | null>
}
