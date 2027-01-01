import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { handleApiRequest } from './router.js'
import { ProviderService } from './services/providerService.js'
import { echoFlowSiHubOAuthService } from './services/echoFlowSiHubOAuthService.js'
import { SettingsService } from './services/settingsService.js'
import { conversationService } from './services/conversationService.js'
import { SavedProviderSchema, type SavedProvider, UpdateProviderSchema } from './types/provider.js'
import { isPublicBusinessPathAllowed } from './publicAccess.js'
import { ApiClient } from '../../mobile/src/core/client.js'
import { loadRuntimeDirectory, loadRuntimeModels } from '../../mobile/src/core/runtimeCatalog.js'

const provider: SavedProvider = {
  id: 'fixture-provider', presetId: 'custom', name: 'Fixture', apiKey: 'fake-existing-key',
  baseUrl: 'https://fixture.invalid', apiFormat: 'anthropic', runtimeKind: 'anthropic_compatible',
  models: { main: 'fixture-model', haiku: 'fixture-model', sonnet: 'fixture-model', opus: 'fixture-model' },
  imageGeneration: { model: 'fixture-image', apiKey: 'fake-image-key' },
  requestCompatibility: { maxOutputTokens: 2048, privateFutureField: 'fake-hidden-value' },
  ...{ futureCredential: 'fake-top-level-secret', env: { PRIVATE_KEY: 'fake-env-secret' } },
}

function request(pathname: string, method = 'GET', body?: unknown, remoteBrowser = true) {
  const url = new URL(pathname, 'https://fixture.invalid')
  const req = new Request(url, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return handleApiRequest(req, url, { remoteBrowser })
}

function updatedProvider(input: Parameters<ProviderService['updateProvider']>[1]): SavedProvider {
  // A null edit removes a saved setting. Keep unedited extensions for the projection tests.
  const updated: Record<string, unknown> = structuredClone(provider)
  for (const [field, value] of Object.entries(UpdateProviderSchema.parse(input))) {
    if (value === null) delete updated[field]
    else if (value !== undefined) updated[field] = value
  }
  return SavedProviderSchema.loose().parse(updated)
}

beforeEach(() => {
  // All persistence and runtime boundaries are substituted before any request.
  spyOn(ProviderService.prototype, 'getProvider').mockResolvedValue(structuredClone(provider))
  spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({ providers: [structuredClone(provider)], activeId: provider.id, providerOrder: [provider.id] })
  spyOn(ProviderService.prototype, 'addProvider').mockImplementation(async input => ({ ...structuredClone(provider), ...input }))
  spyOn(ProviderService.prototype, 'updateProvider').mockImplementation(async (_id, input) => updatedProvider(input))
  spyOn(ProviderService.prototype, 'deleteProvider').mockResolvedValue(undefined)
  spyOn(ProviderService.prototype, 'activateProvider').mockResolvedValue(undefined)
  spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue({ language: 'en', alwaysThinkingEnabled: true, env: { API_KEY: 'fake-never-expose' }, hooks: { dangerous: true } })
  spyOn(SettingsService.prototype, 'updateUserSettings').mockResolvedValue(undefined)
  spyOn(SettingsService.prototype, 'getAgentTeamsEnabled').mockResolvedValue(true)
  spyOn(conversationService, 'getActiveSessions').mockReturnValue([])
})
afterEach(() => mock.restore())

describe('remote browser API routing', () => {
  test('remote provider list distinguishes account keys from custom keys and rotates the edit revision', async () => {
    const bound: SavedProvider = {
      ...provider, id: 'linked', credentialSource: {
        kind: 'echoflow-token', endpoint: 'main', accountId: 'private-user', tokenId: 'private-id', tokenName: 'private-alias',
      },
    }
    const personal: SavedProvider = {
      ...provider, id: 'personal', credentialSource: {
        kind: 'echoflow-token', endpoint: 'dedicated', personal: true, tokenId: 'private-personal', tokenName: 'private-name',
      },
    }
    spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({
      activeId: provider.id, providers: [provider, bound, personal], providerOrder: [provider.id, bound.id, personal.id],
    })
    const list = async () => {
      const reply = await request('/api/providers')
      expect(reply.status).toBe(200)
      const rows = (await reply.json()).providers
      expect(JSON.stringify(rows)).not.toMatch(/private-|fake-|credentialSource|tokenId|accountId|tokenName/)
      expect(rows[0]).not.toHaveProperty('accountRoute')
      expect(rows[1]).toMatchObject({ accountRoute: 'main-key', hasModelCatalog: false })
      expect(rows[2]).toMatchObject({ accountRoute: 'dedicated-key', hasModelCatalog: false })
      expect(rows[2].editRevision).toBeString()
      return rows[2].editRevision
    }
    const before = await list()
    expect(await list()).toBe(before)
    personal.apiKey = 'private-replacement'
    expect(await list()).not.toBe(before)
  })

  test('paired model choices follow the account catalog, logout and reauthorization without activation', async () => {
    const grantId = crypto.randomUUID()
    const account: SavedProvider = {
      ...provider, id: 'account', presetId: 'echoflowsihub', apiKey: '',
      proxy: { mode: 'manual', url: 'http://private-proxy.invalid' },
      credentialSource: {
        kind: 'echoflowsihub-app-oauth', subject: 'private-subject', bindingId: 'private-binding', grantId,
        models: [
          { id: 'fixture-model', protocol: 'anthropic_messages' },
          { id: 'gpt-5', protocol: 'openai_responses' },
        ],
      },
    }
    const free: SavedProvider = {
      ...provider, id: 'free', presetId: 'echoflowai', apiKey: '', apiFormat: 'openai_chat',
      credentialSource: {
        kind: 'echoflow-main-free', tokenId: 'private-token', tokenName: 'private-name', accountId: 'private-account',
        freeModels: ['fixture-model', 'free-extra', 'fixture-model'], chatFreeModels: ['fixture-model'],
      },
    }
    const providers = [provider, account, free]
    spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({
      activeId: free.id, providers, providerOrder: providers.map(item => item.id),
    })
    spyOn(ProviderService.prototype, 'getOfficialProviderModels').mockResolvedValue(provider.models)
    let signedIn = true
    let retired: string | undefined
    // Use the same fixture grant for the live catalog and the authorization check.
    spyOn(echoFlowSiHubOAuthService, 'selectionModels').mockImplementation(source =>
      signedIn && source.grantId === grantId ? source.models.filter(model => model.id !== retired) : [])
    const auth = spyOn(ProviderService.prototype, 'checkAuthStatus').mockImplementation(async id => ({
      hasAuth: id === provider.id || (signedIn && (id === account.id || id === free.id)), source: 'none',
    }))
    const reads: string[] = []
    const responses: string[] = []
    const client = new ApiClient({ id: 'paired', auth: 'remote', name: 'Desk', url: 'https://fixture.invalid' }, 'fake-device', {
      fetch: async (input, init) => {
        const url = new URL(input)
        reads.push(init.method)
        expect(isPublicBusinessPathAllowed(url, init.method)).toBe(true)
        const response = await request(url.pathname + url.search, init.method)
        responses.push(await response.clone().text())
        return response
      },
    })
    const signal = new AbortController().signal
    const load = () => loadRuntimeDirectory(client, signal)
    const initial = await load()
    expect(initial.activeId).toBe(free.id)
    expect((await loadRuntimeModels(client, initial, free.id, signal)).map(model => model.id)).toEqual(['fixture-model', 'free-extra'])
    const inactive = await loadRuntimeModels(client, initial, account.id, signal)
    expect(inactive.map(model => model.id)).toEqual(['fixture-model', 'gpt-5'])
    expect(inactive[1]?.supportedReasoningEfforts).toContain('high')
    retired = 'fixture-model'
    const updated = await loadRuntimeModels(client, await load(), account.id, signal)
    expect(updated.map(model => model.id)).toEqual(['gpt-5'])
    signedIn = false
    const loggedOut = await load()
    for (const saved of [account, free]) {
      expect(auth).toHaveBeenCalledWith(saved.id)
      expect(loggedOut.sources.find(source => source.id === saved.id)?.auth).toBe('missing')
      expect(await loadRuntimeModels(client, loggedOut, saved.id, signal)).toEqual([])
      const catalog = await request('/api/models/catalog?provider=' + saved.id)
      expect(await catalog.json()).toEqual({ hasAuth: false, models: [] })
    }
    expect(loggedOut.defaults.models).toEqual([])
    signedIn = true
    if (account.credentialSource?.kind !== 'echoflowsihub-app-oauth') throw new Error('Missing fixture catalog')
    account.credentialSource.models = [{ id: 'replacement', protocol: 'anthropic_messages' }]
    const restored = await load()
    expect((await loadRuntimeModels(client, restored, account.id, signal)).map(model => model.id)).toEqual(['replacement'])
    auth.mockRejectedValueOnce(new Error('private-auth-failure'))
    const unavailable = await request('/api/models/catalog?provider=account')
    expect(await unavailable.json()).toEqual({ hasAuth: null, models: [] })
    expect(new Set(reads)).toEqual(new Set(['GET']))
    expect(responses.join('')).not.toMatch(/private-|fake-|credentialSource|bindingId|grantId|accountId|tokenName|protocol":"(?:anthropic_messages|openai_responses)/)
    expect(responses.join('').includes(grantId)).toBe(false)
    expect(ProviderService.prototype.activateProvider).not.toHaveBeenCalled()
  })

  test('the saved catalog only accepts a single read of a known account provider', async () => {
    const saved: SavedProvider = {
      ...provider, id: 'account', presetId: 'echoflowai', apiKey: '',
      credentialSource: {
        kind: 'echoflow-main-free', tokenId: 'private-token', tokenName: 'private-name', freeModels: ['allowed'],
      },
    }
    spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({
      activeId: provider.id, providers: [provider, saved], providerOrder: [provider.id, saved.id],
    })
    const auth = spyOn(ProviderService.prototype, 'checkAuthStatus').mockResolvedValue({ hasAuth: true, source: 'none' })
    for (const path of [
      '/api/models/catalog?provider=unknown',
      '/api/models/catalog?provider=fixture-provider',
      '/api/models/catalog?provider=account&refresh=true',
      '/api/models/catalog?provider=account&provider=unknown',
      '/api/models/catalog/extra?provider=account',
    ]) expect((await request(path)).status).toBe(404)
    expect((await request('/api/models/catalog?provider=account', 'POST')).status).toBe(405)
    expect((await request('/api/echoflowsihub-app-oauth')).status).toBe(403)
    expect(auth).not.toHaveBeenCalled()
    const catalog = await (await request('/api/models/catalog?provider=account')).json()
    expect(catalog).toMatchObject({ hasAuth: true, models: [{ id: 'allowed' }] })
    expect(catalog.models).toHaveLength(1)
    expect(Object.keys(catalog).sort()).toEqual(['hasAuth', 'models'])
  })

  test('preserves cancellation when rewriting a remote provider request', async () => {
    const controller = new AbortController()
    const url = new URL(`https://fixture.invalid/api/providers/${provider.id}`)
    const req = new Request(url, {
      method: 'PUT',
      signal: controller.signal,
      body: JSON.stringify({ name: 'Renamed', requestCompatibility: { omitClientIdentity: true } }),
    })
    let abortedBeforeWrite: boolean | undefined
    const update = spyOn(ProviderService.prototype, 'updateProvider').mockImplementation(async (_id, input, signal) => {
      abortedBeforeWrite = signal?.aborted
      controller.abort()
      return updatedProvider(input)
    })
    const response = await handleApiRequest(req, url, { remoteBrowser: true })
    expect(response.status).toBe(200)
    expect(update).toHaveBeenCalledTimes(1)
    expect(abortedBeforeWrite).toBe(false)
    expect(update.mock.calls[0]?.[2]?.aborted).toBe(true)
    expect(update.mock.calls[0]?.[1].requestCompatibility).toEqual({ privateFutureField: 'fake-hidden-value' })
  })

  test('projects provider list, get, and create responses while local desktop retains full records', async () => {
    for (const pathname of ['/api/providers', `/api/providers/${provider.id}`]) {
      const response = await request(pathname)
      expect(response.status).toBe(200)
      const data = await response.json()
      const result = data.provider ?? data.providers[0]
      expect(result.apiKey).toBe('')
      expect(result.hasApiKey).toBe(true)
      expect(result.imageGeneration).toEqual({ protocol: 'openai_images', model: 'fixture-image', apiKey: '', hasApiKey: true })
      expect(result.requestCompatibility).toEqual({ maxOutputTokens: 2048 })
      expect(JSON.stringify(data)).not.toContain('fake-existing-key')
      expect(JSON.stringify(data)).not.toContain('fake-top-level-secret')
      expect(JSON.stringify(data)).not.toContain('fake-env-secret')
    }
    const created = await request('/api/providers', 'POST', { ...provider, apiKey: 'fake-new-key' })
    expect(created.status).toBe(201)
    expect((await created.json()).provider.apiKey).toBe('')
    expect(ProviderService.prototype.addProvider).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'fake-new-key' }), expect.any(AbortSignal),
    )
    expect((await (await request(`/api/providers/${provider.id}`, 'GET', undefined, false)).json()).provider.apiKey).toBe(provider.apiKey)
  })

  test('blank primary/image keys preserve secrets and compatibility updates preserve hidden future fields', async () => {
    const response = await request(`/api/providers/${provider.id}`, 'PUT', {
      name: 'Renamed', apiKey: '', imageGeneration: { model: 'updated-image', apiKey: '' }, requestCompatibility: { maxOutputTokens: 4096 },
    })
    expect(response.status).toBe(200)
    expect(ProviderService.prototype.updateProvider).toHaveBeenCalledWith(provider.id, {
      name: 'Renamed', imageGeneration: { model: 'updated-image', apiKey: 'fake-image-key' },
      requestCompatibility: { maxOutputTokens: 4096, privateFutureField: 'fake-hidden-value' },
    }, expect.any(AbortSignal))
    const data = await response.json()
    expect(data.provider.hasApiKey).toBe(true)
    expect(data.provider.apiKey).toBe('')
    expect(data.provider.requestCompatibility).toEqual({ maxOutputTokens: 4096 })
  })

  test('remote compatibility writes cannot replace hidden extensions or introduce new ones', async () => {
    await request(`/api/providers/${provider.id}`, 'PUT', { requestCompatibility: { maxOutputTokens: 4096, privateFutureField: 'overwrite', env: { NODE_OPTIONS: 'forbidden' } } })
    expect(ProviderService.prototype.updateProvider).toHaveBeenLastCalledWith(provider.id, {
      requestCompatibility: { maxOutputTokens: 4096, privateFutureField: 'fake-hidden-value' },
    }, expect.any(AbortSignal))
    await request('/api/providers', 'POST', { ...provider, requestCompatibility: { maxOutputTokens: 4096, env: { NODE_OPTIONS: 'forbidden' } } })
    expect(ProviderService.prototype.addProvider).toHaveBeenLastCalledWith(
      expect.objectContaining({ requestCompatibility: { maxOutputTokens: 4096 } }), expect.any(AbortSignal),
    )
  })

  test('omitted image key is preserved; explicit replacement reaches service but never response', async () => {
    await request(`/api/providers/${provider.id}`, 'PUT', { imageGeneration: { model: 'updated-image' } })
    expect(ProviderService.prototype.updateProvider).toHaveBeenLastCalledWith(provider.id, {
      imageGeneration: { model: 'updated-image', apiKey: 'fake-image-key' },
    }, expect.any(AbortSignal))
    const replaced = await request(`/api/providers/${provider.id}`, 'PUT', { apiKey: 'fake-replacement', imageGeneration: { model: 'new', apiKey: 'fake-new-image-key' } })
    expect(ProviderService.prototype.updateProvider).toHaveBeenLastCalledWith(provider.id, {
      apiKey: 'fake-replacement', imageGeneration: { model: 'new', apiKey: 'fake-new-image-key' },
    }, expect.any(AbortSignal))
    expect(await replaced.text()).not.toContain('fake-replacement')
  })

  test('replaces visible compatibility fields while preserving hidden fields when clearing controls', async () => {
    for (const patch of [{ sampling: 'unsupported' }, {}, null]) {
      const response = await request(`/api/providers/${provider.id}`, 'PUT', { requestCompatibility: patch })
      expect(response.status).toBe(200)
      expect(ProviderService.prototype.updateProvider).toHaveBeenLastCalledWith(provider.id, {
        requestCompatibility: { privateFutureField: 'fake-hidden-value', ...patch },
      }, expect.any(AbortSignal))
      expect((await response.json()).provider.requestCompatibility).toEqual(patch ?? {})
    }
    // A desktop editor owns the complete object and retains its existing reset semantics.
    const cleared = await request(`/api/providers/${provider.id}`, 'PUT', { requestCompatibility: null }, false)
    expect(cleared.status).toBe(200)
    expect(ProviderService.prototype.updateProvider).toHaveBeenLastCalledWith(provider.id, { requestCompatibility: null }, expect.any(AbortSignal))
    const saved = (await cleared.json()).provider
    expect(saved).not.toHaveProperty('requestCompatibility')
    expect(saved.imageGeneration).toEqual(provider.imageGeneration)
  })

  test('general reads exclude secrets and valid edits including language reset keep exact requested fields', async () => {
    expect(await (await request('/api/settings/user')).json()).toEqual({
      language: 'en', alwaysThinkingEnabled: true, agentTeamsEnabled: true, leanModeEnabled: false,
    })
    const patch = { language: '', chatSendBehavior: 'modifierEnter', workflowKeywordTriggerEnabled: true, alwaysThinkingEnabled: false, outputStyle: 'Learning' }
    const response = await request('/api/settings/user', 'PUT', patch)
    expect(response.status).toBe(200)
    expect(SettingsService.prototype.updateUserSettings).toHaveBeenCalledWith(patch)
  })

  test.each(['LAN', 'public'] as const)('%s pairing reads Lean without granting access to local phone settings', async channel => {
    const settings = {
      language: 'en', leanModeEnabled: true, autoCompactPercent: 80, maxConcurrentSubagents: 3, outputLimitRetry: 'on',
      network: { aiRequestTimeoutMs: 60_000, proxy: { mode: 'manual', url: 'http://private.invalid' } },
      localRedaction: { enabled: true, personalInfo: true, customWords: ['private word'] },
      env: { API_KEY: 'private key' }, hooks: { dangerous: true }, permissions: { allow: ['Read'] },
      webSearch: { apiKey: 'private search key' }, autoUpdateEnabled: true,
    }
    spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue(settings)
    const url = new URL('https://fixture.invalid/api/settings/user?localPhone=true')
    const headers = { 'X-Local-Phone': 'true' }
    const paired = {
      remoteBrowser: true, deviceSignal: new AbortController().signal,
      ...(channel === 'public' && { remoteDeviceId: 'paired-device', isDeviceCurrent: () => true }),
    }
    for (const context of [paired, { ...paired, localPhone: true }]) {
      const read = await handleApiRequest(new Request(url, { headers }), url, context)
      expect(read.status).toBe(200)
      expect(await read.json()).toEqual({ language: 'en', leanModeEnabled: true, agentTeamsEnabled: true })
      for (const patch of [
        { leanModeEnabled: false }, { language: 'zh-CN', leanModeEnabled: false },
        { network: { aiRequestTimeoutMs: 60_000 } }, { localRedaction: settings.localRedaction },
        { maxConcurrentSubagents: 2 }, { env: settings.env }, { permissions: settings.permissions },
      ]) {
        const write = await handleApiRequest(new Request(url, { method: 'PUT', headers, body: JSON.stringify(patch) }), url, context)
        expect(write.status).toBe(400)
      }
    }
    expect(SettingsService.prototype.updateUserSettings).not.toHaveBeenCalled()
  })

  test('exposes the same team capability as desktop but rejects remote changes before persistence', async () => {
    for (const enabled of [false, true]) {
      spyOn(SettingsService.prototype, 'getAgentTeamsEnabled').mockResolvedValue(enabled)
      const remote = await (await request('/api/settings/user')).json()
      const desktop = await (await request('/api/settings/user', 'GET', undefined, false)).json()
      expect(remote.agentTeamsEnabled).toBe(enabled)
      expect(remote.agentTeamsEnabled).toBe(desktop.agentTeamsEnabled)
      expect(remote).not.toHaveProperty('env')
      expect(remote).not.toHaveProperty('hooks')
      const rejected = await request('/api/settings/user', 'PUT', { agentTeamsEnabled: !enabled })
      expect(rejected.status).toBe(400)
      expect(SettingsService.prototype.updateUserSettings).not.toHaveBeenCalled()
    }
    // A mixed patch must be rejected as a whole, not partially apply General
    // preferences while silently ignoring the protected capability switch.
    expect((await request('/api/settings/user', 'PUT', { language: 'zh-CN', agentTeamsEnabled: false })).status).toBe(400)
    expect(SettingsService.prototype.updateUserSettings).not.toHaveBeenCalled()
  })

  test('lets a remote browser read but not change next-prompt suggestions', async () => {
    for (const enabled of [false, true]) {
      spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue({ language: 'en', nextPromptSuggestionsEnabled: enabled })
      const remote = await (await request('/api/settings/user')).json()
      expect(remote.nextPromptSuggestionsEnabled).toBe(enabled)
    }
    const rejected = await request('/api/settings/user', 'PUT', { nextPromptSuggestionsEnabled: true })
    expect(rejected.status).toBe(400)
    expect(SettingsService.prototype.updateUserSettings).not.toHaveBeenCalled()
  })

  test('rechecks waiting questions after automatic answer settings are saved', async () => {
    const refresh = spyOn(conversationService, 'refreshAutoQuestionSettings').mockImplementation(() => {})
    const patch = { autoQuestion: { enabled: true, timeoutMinutes: 5 } }
    expect((await request('/api/settings/user', 'PUT', patch)).status).toBe(200)
    expect(SettingsService.prototype.updateUserSettings).toHaveBeenCalledWith(patch)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  test('projects automatic answer settings into remote General reads', async () => {
    spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue({
      autoQuestion: { enabled: true, timeoutMinutes: 10 },
      env: { API_KEY: 'fake-never-expose' },
    })
    expect(await (await request('/api/settings/user')).json()).toEqual({
      agentTeamsEnabled: true,
      leanModeEnabled: false,
      autoQuestion: { enabled: true, timeoutMinutes: 10 },
    })
  })

  test('rejects protected routes and malformed patches before touching persistence', async () => {
    for (const pathname of ['/api/providers/settings', '/api/providers/cc-switch/scan', '/api/settings/project', '/api/settings/user/extra']) {
      expect((await request(pathname)).status).toBe(403)
    }
    for (const patch of [null, [], 'invalid', { env: { API_KEY: 'forbidden' } }, { alwaysThinkingEnabled: 'true' }]) {
      expect((await request('/api/settings/user', 'PUT', patch)).status).toBe(400)
    }
    expect(SettingsService.prototype.updateUserSettings).not.toHaveBeenCalled()
    const url = new URL('https://fixture.invalid/api/settings/user')
    expect((await handleApiRequest(new Request(url, { method: 'PUT', body: '{broken' }), url, { remoteBrowser: true })).status).toBe(400)
  })

  test('forwards safe mutation results and preserves downstream validation errors', async () => {
    expect((await request(`/api/providers/${provider.id}/activate`, 'POST', {})).status).toBe(200)
    expect(ProviderService.prototype.activateProvider).toHaveBeenCalledWith(provider.id, expect.any(AbortSignal))
    expect((await request(`/api/providers/${provider.id}`, 'DELETE')).status).toBe(200)
    expect(ProviderService.prototype.deleteProvider).toHaveBeenCalledWith(provider.id, expect.any(AbortSignal))
    expect((await request('/api/providers', 'POST', { name: 'missing-required-fields' })).status).toBe(400)
    expect(ProviderService.prototype.addProvider).not.toHaveBeenCalled()
    // Non-settings APIs retain the existing router behavior under remote context.
    expect((await request('/api/nonexistent')).status).toBe(404)
  })
})
