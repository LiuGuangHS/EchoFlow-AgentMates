import '../../../preload.ts'
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { auth as sdkAuth } from '@modelcontextprotocol/sdk/client/auth.js'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import axios, { AxiosError } from 'axios'
import * as log from '../../utils/log.js'
import * as storage from '../../utils/secureStorage/index.js'
import { keychainCacheState } from '../../utils/secureStorage/macOsKeychainHelpers.js'
import type { SecureStorageData } from '../../utils/secureStorage/types.js'
import {
  ClaudeAuthProvider,
  clearMcpClientConfig,
  clearServerTokensFromLocalStorage,
  getMcpClientConfig,
  getServerKey,
  performMCPOAuthFlow,
  revokeServerTokens,
  saveMcpClientSecret,
} from './auth.js'
import type { McpHTTPServerConfig } from './types.js'
import * as xaa from './xaa.js'
import * as idp from './xaaIdpLogin.js'

const name = 'fixture'
const config: McpHTTPServerConfig = { type: 'http', url: 'https://fixture.invalid/mcp' }
const key = getServerKey(name, config)
const revokeConfig: McpHTTPServerConfig = {
  ...config,
  oauth: { authServerMetadataUrl: 'https://auth.invalid/metadata' },
}
const grant = {
  serverName: name,
  serverUrl: config.url,
  accessToken: 'fixture-access',
  refreshToken: 'fixture-refresh',
  expiresAt: 4_100_000_000_000,
  clientId: 'client',
  clientSecret: 'fixture-secret',
  discoveryState: { authorizationServerUrl: 'https://auth.invalid/' },
  stepUpScope: 'read',
  future: true,
}

// Like the Keychain cache, both readers return the same published snapshot.
function useStorage(data: SecureStorageData | null) {
  return spyOn(storage, 'getSecureStorage').mockReturnValue({
    name: 'fixture',
    read: () => data,
    readAsync: async () => data,
    update(next) {
      data = next
      return { success: true }
    },
    delete() {
      data = null
      return true
    },
  })
}

let previousCache: typeof keychainCacheState
let previousAdapter: typeof axios.defaults.adapter

beforeEach(() => {
  previousCache = { ...keychainCacheState }
  previousAdapter = axios.defaults.adapter
})

afterEach(() => {
  Object.assign(keychainCacheState, previousCache)
  axios.defaults.adapter = previousAdapter
})

function mockRevocationMetadata() {
  return spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
    issuer: 'https://auth.invalid/',
    authorization_endpoint: 'https://auth.invalid/authorize',
    token_endpoint: 'https://auth.invalid/token',
    response_types_supported: ['code'],
    revocation_endpoint: 'https://auth.invalid/revoke',
    revocation_endpoint_auth_methods_supported: ['client_secret_post'],
  }))
}

const issuer = 'https://auth.invalid/tenant'
const otherIssuer = 'https://auth.invalid/other'
const stamped = { ...grant, clientIssuer: issuer, tokenIssuer: issuer, discoveryState: undefined }
const transport: { fetch: FetchLike } = globalThis

// Exercise the installed SDK's discovery, registration and token parsing in memory.
function mockOAuth(
  posts: string[],
  server = issuer,
  tokenResponse = () => Response.json({
    access_token: 'rotated', token_type: 'Bearer', expires_in: 3600, issuer: 'https://response.invalid/',
  }),
) {
  return spyOn(transport, 'fetch').mockImplementation(async (input, init) => {
    const { pathname } = new URL(input)
    if (init?.method === 'POST') {
      posts.push(pathname)
      if (pathname === '/token') return tokenResponse()
      if (pathname === '/register') {
        return Response.json({
          client_id: 'registered', redirect_uris: ['https://fixture.invalid/callback'],
          issuer: 'https://response.invalid/',
        })
      }
    } else if (pathname.includes('/.well-known/oauth-protected-resource')) {
      return Response.json({ resource: config.url, authorization_servers: [server] })
    } else if (pathname.includes('/.well-known/oauth-authorization-server')) {
      return Response.json({
        issuer: 'https://metadata.invalid/',
        authorization_endpoint: 'https://auth.invalid/authorize',
        registration_endpoint: 'https://auth.invalid/register',
        token_endpoint: 'https://auth.invalid/token',
        response_types_supported: ['code'],
      })
    }
    throw new Error('Unexpected OAuth request')
  })
}

test('registration and grant keep independent issuers through step-up, discovery and scoped invalidation', async () => {
  using backend = useStorage({ mcpOAuth: { [key]: grant, other: grant }, future: true })
  const provider = new ClaudeAuthProvider(name, config)
  expect((await provider.clientInformation())?.issuer).toBeUndefined()
  expect((await provider.tokens())?.issuer).toBeUndefined()
  await provider.saveClientInformation({ client_id: 'minimal', issuer })
  const tokens = { access_token: 'access', token_type: 'Bearer', refresh_token: 'refresh' }
  await provider.saveTokens({ ...tokens, issuer: otherIssuer })
  const reloaded = new ClaudeAuthProvider(name, config)
  await reloaded.invalidateCredentials('discovery')
  await reloaded.invalidateCredentials('verifier')
  expect(await reloaded.clientInformation()).toMatchObject({ client_id: 'minimal', issuer })
  expect(await reloaded.tokens()).toMatchObject({ ...tokens, issuer: otherIssuer })
  reloaded.markStepUpPending('write')
  expect(await reloaded.tokens()).toMatchObject({ issuer: otherIssuer, refresh_token: undefined })
  await reloaded.invalidateCredentials('client')
  expect((await reloaded.tokens())?.issuer).toBe(otherIssuer)
  const store = storage.getSecureStorage()
  expect(store.read()?.mcpOAuth?.[key]?.clientIssuer).toBeUndefined()
  await reloaded.saveClientInformation({ client_id: 'next', issuer })
  await reloaded.invalidateCredentials('tokens')
  expect(await reloaded.tokens()).toBeUndefined()
  expect(store.read()?.mcpOAuth?.[key]?.tokenIssuer).toBeUndefined()
  expect(await reloaded.clientInformation()).toMatchObject({ client_id: 'next', issuer })
  expect(store.read()).toMatchObject({ mcpOAuth: { [key]: { future: true }, other: grant }, future: true })
  await reloaded.saveClientInformation({ client_id: 'legacy' })
  await reloaded.saveTokens({ ...tokens, issuer: otherIssuer })
  await reloaded.saveTokens(tokens)
  expect((await reloaded.clientInformation())?.issuer).toBeUndefined()
  expect((await reloaded.tokens())?.issuer).toBeUndefined()
})

test('SDK binds registration and token exchange to discovery and repeats registration on an issuer change', async () => {
  using backend = useStorage(null)
  const posts: string[] = []
  const provider = new ClaudeAuthProvider(name, config)
  {
    using requests = mockOAuth(posts, issuer, () => Response.json({
      access_token: 'access', refresh_token: 'refresh', token_type: 'Bearer', issuer: 'https://response.invalid/',
    }))
    const options = { serverUrl: config.url, fetchFn: transport.fetch }
    expect(await sdkAuth(provider, options)).toBe('REDIRECT')
    expect(await sdkAuth(provider, { ...options, authorizationCode: 'code' })).toBe('AUTHORIZED')
  }
  const reloaded = new ClaudeAuthProvider(name, config)
  await reloaded.invalidateCredentials('discovery')
  using requests = mockOAuth(posts, otherIssuer)
  expect(await sdkAuth(reloaded, { serverUrl: config.url, fetchFn: transport.fetch })).toBe('REDIRECT')
  expect(posts).toEqual(['/register', '/token', '/register'])
  expect((await reloaded.clientInformation())?.issuer).toBe(otherIssuer)
  expect((await reloaded.tokens())?.issuer).toBe(issuer)
})

test.each(['legacy', 'equivalent'])('proactive refresh binds the %s grant to the discovered URL', async mode => {
  const binding = mode === 'legacy' ? undefined : 'https://AUTH.invalid:443/tenant/'
  const original = { ...stamped, clientIssuer: binding, tokenIssuer: binding, expiresAt: 0 }
  using backend = useStorage({ mcpOAuth: { [key]: original, other: grant }, future: 'kept' })
  const posts: string[] = []
  using requests = mockOAuth(posts)
  const provider = new ClaudeAuthProvider(name, config)
  const expected = { issuer, access_token: 'rotated', refresh_token: grant.refreshToken }
  expect(await provider.tokens()).toMatchObject(expected)
  expect(posts).toEqual(['/token'])
  const reloaded = new ClaudeAuthProvider(name, config)
  expect(await reloaded.tokens()).toMatchObject(expected)
  expect((await reloaded.clientInformation())?.issuer).toBe(binding ?? issuer)
  expect(storage.getSecureStorage().read()).toMatchObject({
    mcpOAuth: { [key]: { future: true }, other: grant }, future: 'kept',
  })
})

test.each(['clientIssuer', 'tokenIssuer'])('proactive refresh never posts a mismatched %s', async field => {
  const original = { mcpOAuth: { [key]: { ...stamped, [field]: otherIssuer, expiresAt: 0 } } }
  using backend = useStorage(structuredClone(original))
  const posts: string[] = []
  using requests = mockOAuth(posts)
  expect(await new ClaudeAuthProvider(name, config).tokens()).toBeUndefined()
  expect(posts).toEqual([])
  expect(storage.getSecureStorage().read()).toEqual(original)
})

test('a changed discovery URL supersedes in-memory metadata before another proactive refresh', async () => {
  using backend = useStorage({ mcpOAuth: { [key]: {
    ...stamped, expiresAt: 0, discoveryState: { authorizationServerUrl: issuer },
  } } })
  const posts: string[] = []
  using requests = mockOAuth(posts)
  const provider = new ClaudeAuthProvider(name, config)
  await provider.tokens()
  expect(posts).toEqual(['/token'])
  await provider.saveTokens({
    access_token: 'expiring', refresh_token: 'refresh', token_type: 'Bearer', expires_in: 20, issuer,
  })
  await provider.saveDiscoveryState({ authorizationServerUrl: otherIssuer })
  await provider.tokens()
  expect(posts).toEqual(['/token'])
})

test.each(['success', 'invalid_grant'])('a late proactive %s cannot replace a newly bound grant', async outcome => {
  using backend = useStorage({ mcpOAuth: { [key]: { ...stamped, expiresAt: 0 } } })
  const store = storage.getSecureStorage()
  const replacement = {
    mcpOAuth: { [key]: { ...stamped, clientIssuer: otherIssuer, tokenIssuer: otherIssuer, accessToken: 'peer' } },
  }
  const posts: string[] = []
  using requests = mockOAuth(posts, issuer, () => {
    store.update(replacement)
    return outcome === 'success'
      ? Response.json({ access_token: 'late', token_type: 'Bearer' })
      : Response.json({ error: 'invalid_grant' }, { status: 400 })
  })
  const tokens = await new ClaudeAuthProvider(name, config).tokens()
  expect(posts).toEqual(['/token'])
  expect(store.read()).toEqual(replacement)
  expect(tokens).toMatchObject({ access_token: 'peer', issuer: otherIssuer })
})

test('a refresh-only grant that rotated while waiting uses the latest token and issuer', async () => {
  const rotated = { ...stamped, accessToken: '', refreshToken: 'peer-refresh', expiresAt: 0 }
  using backend = useStorage({ mcpOAuth: { [key]: rotated } })
  using stale = spyOn(storage.getSecureStorage(), 'readAsync').mockResolvedValueOnce({
    mcpOAuth: { [key]: { ...grant, expiresAt: 0 } },
  })
  const posts: string[] = []
  using requests = mockOAuth(posts)
  expect(await new ClaudeAuthProvider(name, config).tokens()).toMatchObject({
    access_token: 'rotated', refresh_token: rotated.refreshToken, issuer,
  })
  expect(posts).toEqual(['/token'])
})

test('invalidation while waiting for refresh prevents posting the old token', async () => {
  using backend = useStorage({ mcpOAuth: { other: grant } })
  using stale = spyOn(storage.getSecureStorage(), 'readAsync').mockResolvedValueOnce({
    mcpOAuth: { [key]: { ...stamped, expiresAt: 0 } },
  })
  const posts: string[] = []
  using requests = mockOAuth(posts)
  expect(await new ClaudeAuthProvider(name, config).tokens()).toBeUndefined()
  expect(posts).toEqual([])
  expect(storage.getSecureStorage().read()).toEqual({ mcpOAuth: { other: grant } })
})

test.each(['SDK', 'proactive'])('%s invalid_grant clears only tokens and never returns the rejected grant', async mode => {
  const entry = { ...stamped, expiresAt: mode === 'SDK' ? grant.expiresAt : 0 }
  using backend = useStorage({ mcpOAuth: { [key]: entry } })
  const posts: string[] = []
  using requests = mockOAuth(posts, issuer, () => Response.json({ error: 'invalid_grant' }, { status: 400 }))
  const provider = new ClaudeAuthProvider(name, config)
  if (mode === 'SDK') {
    expect(await sdkAuth(provider, { serverUrl: config.url, fetchFn: transport.fetch })).toBe('REDIRECT')
  }
  expect(await provider.tokens()).toBeUndefined()
  expect(posts).toEqual(['/token'])
  const saved = storage.getSecureStorage().read()?.mcpOAuth?.[key]
  expect(saved?.tokenIssuer).toBeUndefined()
  expect(saved?.refreshToken).toBeUndefined()
  expect(saved).toMatchObject({ clientIssuer: issuer, clientId: grant.clientId, future: true })
})

test.each(['invalid_client', 'unauthorized_client'])('SDK %s clears the old grant and registers again without reusing its token', async error => {
  using backend = useStorage({ mcpOAuth: { [key]: stamped, other: grant } })
  const posts: string[] = []
  using requests = mockOAuth(posts, issuer, () => Response.json({ error }, { status: 400 }))
  const provider = new ClaudeAuthProvider(name, config)
  expect(await sdkAuth(provider, { serverUrl: config.url, fetchFn: transport.fetch })).toBe('REDIRECT')
  expect(posts).toEqual(['/token', '/register'])
  expect(await provider.clientInformation()).toMatchObject({ client_id: 'registered', issuer })
  expect(await provider.tokens()).toBeUndefined()
  expect(storage.getSecureStorage().read()?.mcpOAuth?.other).toEqual(grant)
})

test('a failed proactive write keeps the entire legacy grant unbound', async () => {
  const original = { mcpOAuth: { [key]: { ...grant, expiresAt: Date.now() + 60_000 } } }
  using backend = useStorage(structuredClone(original))
  const store = storage.getSecureStorage()
  using update = spyOn(store, 'update').mockReturnValue({ success: false })
  const posts: string[] = []
  using requests = mockOAuth(posts, grant.discoveryState.authorizationServerUrl)
  const provider = new ClaudeAuthProvider(name, config)
  expect(await provider.tokens()).toMatchObject({ access_token: grant.accessToken, issuer: undefined })
  expect(posts).toEqual(['/token'])
  expect(update).toHaveBeenCalledTimes(1)
  expect(store.read()).toEqual(original)
})

test('equivalent discovery URLs preserve legacy extensions without changing either stored stamp', async () => {
  const state = { authorizationServerUrl: 'https://AUTH.invalid:443/tenant/', extension: 'retained' }
  using backend = useStorage({ mcpOAuth: { [key]: { ...stamped, discoveryState: state } } })
  await new ClaudeAuthProvider(name, config).saveDiscoveryState({ authorizationServerUrl: issuer })
  expect(storage.getSecureStorage().read()?.mcpOAuth?.[key]).toEqual({
    ...stamped, discoveryState: { ...state, authorizationServerUrl: issuer },
  })
})

test.each(['clientIssuer', 'tokenIssuer'])('revocation skips mismatched %s and clears both bindings locally', async field => {
  const entry = { ...grant, clientIssuer: 'https://auth.invalid', tokenIssuer: 'https://auth.invalid', [field]: issuer }
  using backend = useStorage({ mcpOAuth: { [key]: entry } })
  using metadata = mockRevocationMetadata()
  const posts: string[] = []
  axios.defaults.adapter = async request => {
    posts.push(String(request.url))
    throw new Error('Unexpected revocation')
  }
  expect(await revokeServerTokens(name, revokeConfig, { preserveStepUpState: true })).toBe(true)
  expect(posts).toEqual([])
  expect(storage.getSecureStorage().read()?.mcpOAuth?.[key]).toEqual({
    serverName: name, serverUrl: config.url, accessToken: '', expiresAt: 0,
    stepUpScope: 'read', discoveryState: grant.discoveryState, future: true,
  })
})

test.each(['clear', 'reauth'])('a late %s cannot clear a new login on the same connection', async mode => {
  const preserveStepUpState = mode === 'reauth'
  using backend = useStorage({ mcpOAuth: { [key]: grant, other: grant } })
  using metadata = mockRevocationMetadata()
  const store = storage.getSecureStorage()
  const provider = new ClaudeAuthProvider(name, config)
  const sent: (string | null)[] = []
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  axios.defaults.adapter = async request => {
    sent.push(new URLSearchParams(String(request.data)).get('token'))
    started.resolve()
    await resume.promise
    return { config: request, status: 200, statusText: 'OK', data: '', headers: {} }
  }
  const pending = revokeServerTokens(name, revokeConfig, { preserveStepUpState })
  try {
    await Promise.race([started.promise, pending])
    expect(sent).toEqual([grant.refreshToken])
    await provider.saveTokens({
      access_token: 'new-access',
      refresh_token: 'new-refresh',
      token_type: 'Bearer',
      scope: 'new-scope',
    })
    const replacement = structuredClone(store.read())
    using update = spyOn(store, 'update')
    resume.resolve()
    if (preserveStepUpState) {
      await expect(pending).rejects.toThrow('MCP authorization changed during revocation')
    } else {
      await expect(pending).resolves.toBe(false)
    }
    expect(store.read()).toEqual(replacement)
    expect(update).not.toHaveBeenCalled()
    expect(sent).not.toContain('new-access')
    expect(sent).not.toContain('new-refresh')
  } finally {
    resume.resolve()
    await pending.catch(() => {})
  }
})

test('a late step-up revocation never restores a connection cleared during discovery', async () => {
  using backend = useStorage({ mcpOAuth: { [key]: grant, other: grant } })
  const reply = Promise.withResolvers<Response>()
  using metadata = spyOn(globalThis, 'fetch').mockReturnValue(reply.promise)
  const pending = revokeServerTokens(name, revokeConfig, { preserveStepUpState: true })
  try {
    clearServerTokensFromLocalStorage(name, config)
  } finally {
    reply.resolve(new Response(null, { status: 503 }))
  }
  await expect(pending).rejects.toThrow('MCP authorization changed during revocation')
  expect(metadata).toHaveBeenCalledTimes(1)
  expect(storage.getSecureStorage().read()).toEqual({ mcpOAuth: { other: grant } })
})

test('remote failure still clears old credentials and retains the latest step-up state in one write', async () => {
  const scoped = { ...grant, scope: 'old-scope' }
  const original = {
    mcpOAuth: { [key]: scoped },
    future: 'original',
  }
  const latest = {
    mcpOAuth: { [key]: { ...scoped, stepUpScope: 'read write' }, other: grant },
    mcpOAuthClientConfig: { [key]: { clientSecret: 'separate-config' } },
    future: 'updated',
  }
  using backend = useStorage(structuredClone(original))
  const store = storage.getSecureStorage()
  const read = store.read
  const externalWrite = store.update
  using cached = spyOn(store, 'read').mockImplementation(() =>
    keychainCacheState.cache.data === original ? original : read(),
  )
  const transport: { fetch: FetchLike } = globalThis
  using metadata = spyOn(transport, 'fetch').mockImplementation(async () => {
    // An external change bypasses this process's still-warm Keychain cache.
    keychainCacheState.cache = { data: original, cachedAt: Date.now() }
    externalWrite(latest)
    throw new Error('offline')
  })
  using update = spyOn(store, 'update')
  await expect(revokeServerTokens(name, revokeConfig, { preserveStepUpState: true })).resolves.toBe(true)
  expect(metadata).toHaveBeenCalledTimes(1)
  expect(update).toHaveBeenCalledTimes(1)
  expect(await store.readAsync()).toEqual({
    ...latest,
    mcpOAuth: {
      other: grant,
      [key]: {
        serverName: name, serverUrl: config.url, accessToken: '', expiresAt: 0,
        stepUpScope: 'read write', discoveryState: grant.discoveryState, future: true,
      },
    },
  })
})

test('a rejected revocation retries without client credentials and still clears locally after failure', async () => {
  using backend = useStorage({ mcpOAuth: { [key]: grant, other: grant } })
  using metadata = mockRevocationMetadata()
  const requests: { token: string | null; client: boolean; secret: boolean; bearer: boolean }[] = []
  axios.defaults.adapter = async request => {
    const form = new URLSearchParams(String(request.data))
    requests.push({
      token: form.get('token'),
      client: form.has('client_id'),
      secret: form.has('client_secret'),
      bearer: request.headers.get('Authorization') === `Bearer ${grant.accessToken}`,
    })
    const status = requests.length === 1 ? 401 : 503
    throw new AxiosError('offline', undefined, request, undefined, {
      config: request, status, statusText: 'offline', data: '', headers: {},
    })
  }
  await expect(revokeServerTokens(name, revokeConfig)).resolves.toBe(true)
  expect(requests).toEqual([
    { token: grant.refreshToken, client: true, secret: true, bearer: false },
    { token: grant.refreshToken, client: false, secret: false, bearer: true },
    { token: grant.accessToken, client: true, secret: true, bearer: false },
  ])
  expect(storage.getSecureStorage().read()).toEqual({ mcpOAuth: { other: grant } })
})

test.each(['clear', 'reauth'])('a failed %s write is reported and leaves the snapshot intact', async mode => {
  const preserveStepUpState = mode === 'reauth'
  const original = { mcpOAuth: { [key]: grant, other: grant } }
  using backend = useStorage(structuredClone(original))
  using metadata = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
  const store = storage.getSecureStorage()
  using update = spyOn(store, 'update').mockReturnValue({ success: false })
  using debug = spyOn(log, 'logMCPDebug')
  const result = revokeServerTokens(name, revokeConfig, { preserveStepUpState })
  if (preserveStepUpState) {
    await expect(result).rejects.toThrow('Failed to clear stored MCP credentials')
  } else {
    await expect(result).resolves.toBe(false)
  }
  expect(debug).not.toHaveBeenCalledWith(name, 'Cleared stored tokens')
  expect(debug).not.toHaveBeenCalledWith(name, 'Preserved step-up auth state across revocation')
  expect(update).toHaveBeenCalledTimes(1)
  expect(store.read()).toEqual(original)
})

test('a failed token save keeps the step-up requirement and the previous grant', async () => {
  const original = { mcpOAuth: { [key]: grant } }
  using backend = useStorage(structuredClone(original))
  const store = storage.getSecureStorage()
  using update = spyOn(store, 'update').mockReturnValueOnce({ success: false })
  const provider = new ClaudeAuthProvider(name, config)
  provider.markStepUpPending('write')
  const tokens = { access_token: 'new-access', refresh_token: 'new-refresh', token_type: 'Bearer', scope: 'write' }
  await expect(provider.saveTokens(tokens)).rejects.toThrow('Failed to save MCP OAuth credentials')
  expect(store.read()).toEqual(original)
  expect((await provider.tokens())?.refresh_token).toBeUndefined()
  await provider.saveTokens(tokens)
  expect(await provider.tokens()).toMatchObject(tokens)
})

test('registration reports a failed write', async () => {
  using backend = useStorage(null)
  const store = storage.getSecureStorage()
  using update = spyOn(store, 'update').mockReturnValue({ success: false })
  const provider = new ClaudeAuthProvider(name, config)
  await expect(provider.saveClientInformation({
    client_id: 'fixture-id', redirect_uris: ['https://fixture.invalid/callback'],
  })).rejects.toThrow('Failed to save MCP OAuth credentials')
  expect(store.read()).toBeNull()
})

test('an explicit client secret save reports a failed write', () => {
  using backend = useStorage(null)
  const store = storage.getSecureStorage()
  using update = spyOn(store, 'update').mockReturnValue({ success: false })
  expect(() => saveMcpClientSecret(name, config, 'fixture-secret')).toThrow('Failed to save MCP OAuth credentials')
  expect(store.read()).toBeNull()
})

test.each(['interactive', 'silent'])('a failed %s XAA save cannot publish an unpersisted grant and a retry binds the AS', async mode => {
  const issuer = 'https://idp.invalid/'
  const server = { ...config, oauth: { clientId: 'client', xaa: true } }
  const original = {
    mcpOAuthClientConfig: { [key]: { clientSecret: 'fixture-secret' } },
    mcpXaaIdp: { [idp.issuerKey(issuer)]: { idToken: 'fixture-id-token', expiresAt: grant.expiresAt } },
  }
  using backend = useStorage(structuredClone(original))
  const store = storage.getSecureStorage()
  using update = spyOn(store, 'update').mockReturnValue({ success: false })
  using enabled = spyOn(idp, 'isXaaEnabled').mockReturnValue(true)
  using settings = spyOn(idp, 'getXaaIdpSettings').mockReturnValue({ issuer, clientId: 'idp-client' })
  using metadata = spyOn(transport, 'fetch').mockImplementation(async () => Response.json({
    issuer, authorization_endpoint: issuer + 'authorize', token_endpoint: issuer + 'token',
    jwks_uri: issuer + 'keys', response_types_supported: ['code'], subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
  }))
  using exchange = spyOn(xaa, 'performCrossAppAccess').mockResolvedValue({
    access_token: 'fixture-xaa', token_type: 'Bearer', authorizationServerUrl: grant.discoveryState.authorizationServerUrl,
  })
  if (mode === 'interactive') {
    await expect(performMCPOAuthFlow(name, server, () => {}, undefined, { skipBrowserOpen: true }))
      .rejects.toThrow('Failed to save MCP OAuth credentials')
  } else {
    await expect(new ClaudeAuthProvider(name, server).tokens()).resolves.toBeUndefined()
  }
  expect(exchange).toHaveBeenCalledTimes(1)
  expect(update).toHaveBeenCalledTimes(1)
  expect(store.read()).toEqual(original)

  const asUrl = grant.discoveryState.authorizationServerUrl
  update.mockRestore()
  const provider = new ClaudeAuthProvider(name, server)
  if (mode === 'interactive') {
    store.update({ ...original, mcpOAuth: { [key]: { ...stamped, tokenIssuer: otherIssuer } } })
    await performMCPOAuthFlow(name, server, () => {}, undefined, { skipBrowserOpen: true })
  }
  expect(await provider.tokens()).toMatchObject({ access_token: 'fixture-xaa', issuer: asUrl })
  expect((await provider.clientInformation())?.issuer).toBe(asUrl)
  expect(store.read()?.mcpOAuth?.[key]?.tokenIssuer).toBe(asUrl)
  expect(store.read()?.mcpOAuth?.[key]?.refreshToken).toBeUndefined()
})

test('replacing an MCP client secret preserves extension fields and other accounts', () => {
  using backend = useStorage({
    mcpOAuthClientConfig: {
      [key]: { clientSecret: 'old', extension: { version: 2 } },
      other: { clientSecret: 'other' },
    },
    claudeAiOauth: { accessToken: 'legacy' },
    future: true,
  })
  saveMcpClientSecret(name, config, 'new')
  expect(getMcpClientConfig(name, config)).toEqual({
    clientSecret: 'new', extension: { version: 2 },
  })
  clearMcpClientConfig(name, config)
  expect(storage.getSecureStorage().read()).toEqual({
    mcpOAuthClientConfig: { other: { clientSecret: 'other' } },
    claudeAiOauth: { accessToken: 'legacy' },
    future: true,
  })
})

test('scoped invalidation keeps the grant and other servers until explicitly cleared', async () => {
  using backend = useStorage({ mcpOAuth: { [key]: grant, other: grant } })
  const provider = new ClaudeAuthProvider(name, config)
  const store = storage.getSecureStorage()
  await provider.invalidateCredentials('client')
  expect(await provider.clientInformation()).toBeUndefined()
  await provider.redirectToAuthorization(new URL('https://auth.invalid/?scope=write'))
  expect(store.read()?.mcpOAuth?.[key]?.stepUpScope).toBe('write')
  await provider.invalidateCredentials('discovery')
  expect(await provider.discoveryState()).toBeUndefined()
  expect(store.read()?.mcpOAuth?.[key]?.stepUpScope).toBeUndefined()
  expect(await provider.tokens()).toMatchObject({
    access_token: 'fixture-access', refresh_token: 'fixture-refresh',
  })
  expect(store.read()?.mcpOAuth?.[key]?.future).toBe(true)
  clearServerTokensFromLocalStorage(name, config)
  expect(store.read()).toEqual({ mcpOAuth: { other: grant } })
})

test('a verifier can be invalidated before any credentials have been persisted', async () => {
  using backend = useStorage(null)
  const provider = new ClaudeAuthProvider(name, config)
  await provider.saveCodeVerifier('fixture-verifier')
  await provider.invalidateCredentials('verifier')
  await expect(provider.codeVerifier()).rejects.toThrow('No code verifier saved')
  expect(storage.getSecureStorage().read()).toBeNull()
})

test('discovery reads legacy metadata and preserves extensions when compacting the cache', async () => {
  const metadata = {
    resourceMetadata: { resource: config.url },
    authorizationServerMetadata: {
      issuer: 'https://auth.invalid/',
      authorization_endpoint: 'https://auth.invalid/authorize',
      token_endpoint: 'https://auth.invalid/token',
      response_types_supported: ['code'],
    },
  }
  const legacy = { ...grant.discoveryState, ...metadata, extension: 'retained' }
  using backend = useStorage({
    mcpOAuth: { [key]: { ...grant, discoveryState: legacy } },
  })
  const provider = new ClaudeAuthProvider(name, config)
  expect(await provider.discoveryState()).toMatchObject(metadata)
  const urls = { ...grant.discoveryState, resourceMetadataUrl: 'https://fixture.invalid/metadata' }
  const response = { ...urls, ...metadata, transient: 'not a storage field' }
  await provider.saveDiscoveryState(response)
  const expected = { ...urls, extension: 'retained' }
  const store = storage.getSecureStorage()
  expect(store.read()?.mcpOAuth?.[key]).toEqual({ ...grant, discoveryState: expected })

  await provider.invalidateCredentials('tokens')
  expect(store.read()?.mcpOAuth?.[key]?.refreshToken).toBeUndefined()
  expect(await provider.tokens()).toBeUndefined()
  await revokeServerTokens(name, config, { preserveStepUpState: true })
  expect(store.read()?.mcpOAuth?.[key]?.discoveryState).toEqual(expected)

  const replacement = { authorizationServerUrl: 'https://other.invalid/' }
  await provider.saveDiscoveryState(replacement)
  expect(store.read()?.mcpOAuth?.[key]?.discoveryState).toEqual(replacement)
})

for (const change of ['tokens', 'client', 'discovery', 'all', 'scope', 'logout', 'config'] as const) {
  test(`a failed MCP ${change} update leaves the shared snapshot intact`, async () => {
    const original = {
      mcpOAuth: { [key]: grant },
      mcpOAuthClientConfig: { [key]: { clientSecret: 'fixture-config' } },
    }
    using backend = useStorage(structuredClone(original))
    const store = storage.getSecureStorage()
    using update = spyOn(store, 'update').mockReturnValue({ success: false })
    const provider = new ClaudeAuthProvider(name, config)
    if (change === 'scope') {
      await provider.redirectToAuthorization(new URL('https://auth.invalid/?scope=write'))
    } else if (change === 'logout') {
      clearServerTokensFromLocalStorage(name, config)
    } else if (change === 'config') {
      clearMcpClientConfig(name, config)
    } else {
      await provider.invalidateCredentials(change)
    }
    expect(update).toHaveBeenCalledTimes(1)
    expect(await store.readAsync()).toEqual(original)
  })
}
