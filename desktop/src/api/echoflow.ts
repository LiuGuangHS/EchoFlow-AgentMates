import { api, ApiError, getApiUrl, getAuthToken } from './client'
import { isLocalSiHubHost, supportsSiHubSignIn } from './models'
import type {
  ApiFormat,
  CreateProviderInput,
  ProviderModelsResult,
  ProviderTestResult,
  SavedProvider,
  TestProviderConfigInput,
} from '../types/provider'

export type EchoFlowEndpoint = 'main' | 'dedicated'

export const ECHOFLOW_BASE_URLS: Record<EchoFlowEndpoint, string> = {
  main: 'https://api.echoflowai.cc',
  dedicated: 'https://expapi.echoflowai.cc',
}

export interface EchoFlowTokenOption {
  id: string
  name: string
  keyPreview: string
  hasKey?: boolean
  keyState?: 'pending_listing' | 'key_mismatch'
  pendingProviderSync?: boolean
  status?: string
  group?: string
  groupIds?: number[]
  routingPriority?: string
  automatic?: boolean
  remainQuota?: number
  unlimitedQuota?: boolean
  remainQuotaText?: string
}

export interface EchoFlowAccount {
  userId: string
  balance?: number
  currencySymbol?: string
  currencyTokens?: boolean
  userGroup?: string
  username?: string
  tokens?: EchoFlowTokenOption[]
  refreshedAt?: number
  endpoint?: EchoFlowEndpoint
  /** False when the stored credential is a session this process no longer holds. */
  live?: boolean
}

export type EchoFlowFreeTierStatus = {
  signedIn: boolean
  ready: boolean
  enabled: boolean
  canPrepare?: boolean
  reason?: string
  expiresAt?: number
  freeModels: string[]
  /** Kept for compatibility with older local state; the free model list is authoritative. */
  chatFreeModels: string[]
  perMinute?: number
  perDay?: number
  usedToday?: number
  remainingToday?: number
  resetAt?: number
  message?: string
}

export type EchoFlowChannelTarget = {
  providerId?: string
  expectedRevision?: string
}

export type EchoFlowFreeSelection = EchoFlowChannelTarget & {
  tokenId?: string
  model?: string
}

export type EchoFlowTokenSource = {
  endpoint: EchoFlowEndpoint
  tokenId: string
  userId?: string
  tokenName: string
  keyPreview: string
  remainQuota?: number
  unlimitedQuota?: boolean
  remainQuotaText?: string
}

export type EchoFlowProviderCreateInput = Omit<CreateProviderInput, 'presetId' | 'apiKey'> & EchoFlowTokenSource
export type EchoFlowProviderTestInput = Omit<TestProviderConfigInput, 'apiKey'> & Pick<EchoFlowTokenSource, 'endpoint' | 'tokenId' | 'userId'>
export type EchoFlowProviderModelsInput = Pick<EchoFlowTokenSource, 'endpoint' | 'tokenId' | 'userId'>

type EchoFlowTokenSelectionResponse =
  | { token: Pick<EchoFlowTokenOption, 'id' | 'name' | 'keyPreview'> }
  | { provider: { id: string } }

export type EchoFlowSiHubStatus =
  | { loggedIn: false }
  | {
      loggedIn: true
      subject: string
      bindingId?: string
      grantId?: string
      supportsGrantId?: boolean
      supportsProviderTarget?: boolean
      name?: string
      expiresAt: number
      requiresModelSelection?: boolean
      availableModels?: string[]
    }

export type EchoFlowSiHubTarget = {
  subject: string
  bindingId: string
  /** Omit for older hosts with a strict schema. Null explicitly pins an unversioned account. */
  grantId?: string | null
}

export type EchoFlowChannelSource =
  | { kind: 'account'; endpoint: EchoFlowEndpoint; userId: string; id: string }
  | { kind: 'personal'; id: string }
  | ({ kind: 'oauth' } & EchoFlowSiHubTarget)
type ChannelWriteTarget = { providerId?: string | null; expectedRevision?: string }
export type EchoFlowProviderTarget = { providerId?: string; editRevision?: string }
export type EchoFlowCatalog = EchoFlowProviderTarget & {
  supportsProviderTarget?: boolean
  models: { id: string; protocol?: string }[]
  group?: string
  id?: string
}

export type EchoFlowAccountGroup = {
  id?: number | string
  name: string
  label?: string
  ratio?: number
  description?: string
  available?: boolean
}

export type EchoFlowDesktopAuthStatus = {
  status: 'pending' | 'authorized' | 'failed' | 'expired' | 'cancelled'
  callbackReceived?: boolean
  reason?: 'denied' | 'exchange_failed' | 'account_unverified' | 'save_failed'
  account?: EchoFlowAccount
  message?: string
}

const cancelDesktopAuthPath = '/api/echoflow/desktop-auth-cancel'

// A host change publishes the new URL and token before aborting the old
// connection. A pending loopback listener still belongs to the original host.
export function captureDesktopAuthCleanup() {
  if (!isLocalSiHubHost()) return
  const url = getApiUrl(cancelDesktopAuthPath)
  const token = getAuthToken()
  return async (attemptId: string) => {
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
      body: JSON.stringify({ attemptId }), signal: AbortSignal.timeout(5000),
    })
    await response.body?.cancel()
  }
}

export type EchoFlowSiHubBrowserAuthStart = {
  grantId?: string
  state: string
  authorizeUrl: string
  redirectUri: string
  expiresAt: number
}

export type EchoFlowSiHubBrowserAuthResult =
  | { ok: true }
  | { pending: true; syncFailed: true }
type PersonalKeyChange =
  | { action: 'add'; name: string; key: string }
  | { action: 'rename'; id: string; name: string }
  | { action: 'remove'; id: string }

function siHubBinding({ subject, bindingId, grantId }: EchoFlowSiHubTarget) {
  return { subject, bindingId, ...(grantId !== undefined && { grantId }) }
}

async function siHubModels(target: EchoFlowSiHubTarget, action?: ({ model: string } & ChannelWriteTarget) | { sync: true }) {
  if (!supportsSiHubSignIn()) throw new ApiError(403, { error: 'desktop_only' })
  return api.post<EchoFlowCatalog>('/api/echoflowsihub-app-oauth/models', { ...siHubBinding(target), ...action })
}

export const echoflowApi = {
  personalKeys: () => api.get<{ keys: EchoFlowTokenOption[] }>('/api/echoflow/personal-keys'),
  changePersonalKey: (change: PersonalKeyChange) =>
    api.post<{ key: EchoFlowTokenOption }>('/api/echoflow/personal-keys', change),
  channel: (source: EchoFlowChannelSource, selection?: ChannelWriteTarget & { model: string; apiFormat?: ApiFormat; group?: string }) =>
    source.kind === 'oauth'
      ? siHubModels(source, selection && {
          model: selection.model,
          ...(selection.providerId !== undefined && { providerId: selection.providerId }),
          ...(selection.expectedRevision !== undefined && { expectedRevision: selection.expectedRevision }),
        })
      : api.post<EchoFlowCatalog>('/api/echoflow/channel', { source, ...selection }),
  echoflowsihubStatus: () => api.get<EchoFlowSiHubStatus>('/api/echoflowsihub-app-oauth'),
  echoflowsihubSync: (subject: string, bindingId: string, grantId?: string | null) =>
    siHubModels({ subject, bindingId, grantId }, { sync: true }),
  echoflowsihubLogout: async (target?: EchoFlowSiHubTarget) => {
    if (!supportsSiHubSignIn()) throw new ApiError(403, { error: 'desktop_only' })
    const path = '/api/echoflowsihub-app-oauth'
    return target ? api.delete<{ revoked: boolean }>(path, siHubBinding(target)) : api.delete<{ revoked: boolean }>(path)
  },
  echoflowsihubBrowserStart: () =>
    api.post<EchoFlowSiHubBrowserAuthStart>('/api/echoflowsihub-app-oauth/browser-start', {}),
  echoflowsihubBrowserCallback: (callback: string) =>
    api.post<EchoFlowSiHubBrowserAuthResult>('/api/echoflowsihub-app-oauth/callback', { callback }),
  echoflowsihubBrowserCancel: (state: string) =>
    api.post<{ ok: true }>('/api/echoflowsihub-app-oauth/cancel', { state }),
  getAccounts: () => api.get<{
    account: EchoFlowAccount | null
    accounts: Record<EchoFlowEndpoint, EchoFlowAccount | null>
  }>('/api/echoflow'),
  bindAccount: (endpoint: EchoFlowEndpoint, userId: string, managementToken: string) =>
    api.post<{ account: EchoFlowAccount }>('/api/echoflow/account', { userId, managementToken, endpoint }),
  refreshAccount: (endpoint: EchoFlowEndpoint, userId?: string) =>
    api.put<{ account: EchoFlowAccount }>('/api/echoflow/account', { endpoint, ...(userId && { userId }) }),
  updateEndpoint: (endpoint: EchoFlowEndpoint) =>
    api.patch<{ account: EchoFlowAccount }>('/api/echoflow/account', { endpoint }),
  selectToken: (endpoint: EchoFlowEndpoint, tokenId: string, providerId?: string) =>
    api.post<EchoFlowTokenSelectionResponse>('/api/echoflow/select-token', { endpoint, tokenId, ...(providerId ? { providerId } : {}) }),
  getTokenKey: (endpoint: EchoFlowEndpoint, tokenId: string) =>
    api.post<{ token: { id: string; name: string; key: string } }>('/api/echoflow/token', { endpoint, tokenId }),
  createToken: (endpoint: EchoFlowEndpoint, name?: string, userId?: string) =>
    api.post<{ account: EchoFlowAccount }>('/api/echoflow/create-token', { endpoint, ...(name && { name }), ...(userId && { userId }) }),
  prepareMainToken: (userId: string) =>
    api.post<EchoFlowProviderTarget & { token: EchoFlowTokenOption }>('/api/echoflow/prepare-main-token', { userId }),
  freeTier: (force = false, userId?: string) => {
    const query = new URLSearchParams()
    if (force) query.set('refresh', '1')
    if (userId !== undefined) query.set('userId', userId)
    return api.get<{ status: EchoFlowFreeTierStatus }>('/api/echoflow/free-tier' + (query.size ? '?' + query : ''))
  },
  createFreeProvider: (input: EchoFlowFreeSelection & { userId?: string; name?: string } = {}) =>
    api.post<{ provider: SavedProvider }>('/api/echoflow/free-provider', input),
  resetTokenKey: (tokenId: string, userId?: string) =>
    api.post<{ token: Pick<EchoFlowTokenOption, 'id' | 'name' | 'keyPreview'> }>('/api/echoflow/reset-token-key', { endpoint: 'main', tokenId, ...(userId && { userId }) }),
  bindTokenKey: (endpoint: EchoFlowEndpoint, tokenId: string, key: string, userId?: string) =>
    api.post<{ token: EchoFlowTokenOption }>('/api/echoflow/bind-token-key', { endpoint, tokenId, key, ...(userId && { userId }) }),
  updateTokens: (input: {
    userId?: string
    ids: string[]
    updateFields: string[]
    fields: { name?: string; groupIds?: number[]; routingPriority?: string; unlimitedQuota?: boolean }
  }) => api.put<{ tokens: EchoFlowTokenOption[] }>('/api/echoflow/update-tokens', { endpoint: 'main', ...input }),
  listGroups: (endpoint: EchoFlowEndpoint = 'main', userId?: string) =>
    api.get<{ groups: EchoFlowAccountGroup[]; ratios?: Record<string, number> }>(`/api/echoflow/groups?endpoint=${endpoint}${userId ? '&userId=' + encodeURIComponent(userId) : ''}`),
  tokenUsage: (userId?: string) =>
    api.get<{
      usage: Record<string, number>
      tokenUsage: Record<string, number>
      tokenUsageText?: Record<string, string>
    }>('/api/echoflow/token-usage' + (userId ? '?userId=' + encodeURIComponent(userId) : '')),
  startDesktopAuth: () =>
    api.post<{ attemptId: string; authUrl: string; expiresAt: number }>('/api/echoflow/desktop-auth-start', {}),
  desktopAuthStatus: (attemptId: string) =>
    api.get<EchoFlowDesktopAuthStatus>(`/api/echoflow/desktop-auth-status?attemptId=${encodeURIComponent(attemptId)}&progress=1`),
  cancelDesktopAuth: (attemptId: string) =>
    api.post<EchoFlowDesktopAuthStatus>(cancelDesktopAuthPath, { attemptId }),
  createProviderFromToken: (input: EchoFlowProviderCreateInput) =>
    api.post<{ provider: SavedProvider }>('/api/echoflow/provider', input),
  testProviderFromToken: (input: EchoFlowProviderTestInput) =>
    api.post<{ result: ProviderTestResult }>('/api/echoflow/test-provider', input),
  fetchModelsFromToken: (input: EchoFlowProviderModelsInput) =>
    api.post<ProviderModelsResult>('/api/echoflow/models', input),
  disconnectAccount: (endpoint: EchoFlowEndpoint, userId?: string) =>
    api.delete<{ ok: true }>('/api/echoflow/account', { endpoint, ...(userId && { userId }) }),
}
