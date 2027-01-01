import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { existsSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { createServerTestSandbox, removeTestSandbox } from '../../../scripts/pr/test-environment.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { handleModelsApi } from '../api/models.js'
import { handleApiRequest } from '../router.js'
import {
  CreateProviderSchema, type EchoFlowSiHubSource, ProviderCredentialSourceSchema, type SavedProvider, UpdateProviderSchema,
} from '../types/provider.js'
import { getRuntimeSettings } from '../ws/handler.js'
import { ECHOFLOW_BASE_URLS } from './echoflowApiService.js'
import { getEchoFlowInternalDir } from './echoFlowConfigRoot.js'
import { ECHOFLOW_MAIN_FREE_BASE_URL, echoFlowMainFreeService } from './echoFlowMainFreeService.js'
import { ECHOFLOWSIHUB_OAUTH } from './echoFlowSiHubOAuthService.js'
import { ManagedSettingsService } from './managedSettingsService.js'
import { accountProxyRevision } from './providerRuntimeEnv.js'
import {
  type ExpectedEchoFlowProvider, providerEditRevision, type ProviderProcessBinding, ProviderService,
} from './providerService.js'
import { withJsonFileLease } from './recoverableJsonFile.js'
import { SettingsService } from './settingsService.js'

const draft = {
  presetId: 'custom', name: 'Existing', apiKey: 'fixture-only', baseUrl: 'https://fixture.invalid',
  models: { main: 'local:7b', haiku: '', sonnet: '', opus: '' },
}
let sandbox: string
let indexPath: string
let originalHome: string | undefined
let originalConfig: string | undefined

beforeEach(async () => {
  sandbox = await createServerTestSandbox()
  originalHome = process.env.HOME
  originalConfig = process.env.CLAUDE_CONFIG_DIR
  process.env.HOME = sandbox
  process.env.CLAUDE_CONFIG_DIR = sandbox
  indexPath = join(getEchoFlowInternalDir(sandbox), 'providers.json')
  resetSettingsCache()
})

afterEach(() => {
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfig
  resetSettingsCache()
  removeTestSandbox(sandbox, 'provider transactions')
})

test.each([false, true])('a default launch rejects a model read during a provider switch (switched back=%s)', async switchedBack => {
  const service = new ProviderService()
  const first = await service.addProvider(draft)
  const next = await service.addProvider({ ...draft, name: 'Other', models: { ...draft.models, main: 'other' } })
  await service.activateProvider(first.id, undefined, 'first:1m')
  const read = ManagedSettingsService.prototype.readSettings
  const trap = spyOn(ManagedSettingsService.prototype, 'readSettings').mockImplementationOnce(async (...args) => {
    await service.activateProvider(next.id, undefined, 'next:1m')
    const result = await read.call(new ManagedSettingsService(), ...args)
    if (switchedBack) await service.activateProvider(first.id, undefined, 'first:1m')
    return result
  })
  try {
    await expect(getRuntimeSettings()).rejects.toMatchObject({ statusCode: 409 })
  } finally {
    trap.mockRestore()
  }
  expect(await getRuntimeSettings()).toMatchObject(switchedBack
    ? { providerId: first.id, model: 'first:1m' }
    : { providerId: next.id, model: 'next:1m' })
})

test('a default launch rechecks the managed model after async preparation even for the same provider', async () => {
  const service = new ProviderService()
  const provider = await service.addProvider({ ...draft, activateOnSave: true })
  await service.setCurrentModel('local:7b:1m', provider.id)
  const permission = spyOn(SettingsService.prototype, 'getPermissionMode').mockImplementationOnce(async () => {
    await service.setCurrentModel('replacement:1m', provider.id)
    return 'default'
  })
  try {
    await expect(getRuntimeSettings()).rejects.toMatchObject({ statusCode: 409 })
  } finally {
    permission.mockRestore()
  }
  expect(await getRuntimeSettings()).toMatchObject({ providerId: provider.id, model: 'replacement:1m' })
})

function siHubCatalog(...ids: string[]) {
  return {
    kind: 'echoflowsihub-app-oauth' as const, subject: 'fixture', bindingId: 'binding',
    models: ids.map(id => ({ id, protocol: 'anthropic_messages' as const })),
  }
}

function freeCatalog(...freeModels: string[]) {
  return {
    kind: 'echoflow-main-free' as const, accountId: 'fixture-account', tokenId: 'fixture-token',
    tokenName: 'Fixture', freeModels,
  }
}

const accountProvider = {
  ...draft,
  presetId: 'echoflowai',
  baseUrl: ECHOFLOW_BASE_URLS.main,
  credentialSource: {
    kind: 'echoflow-token', endpoint: 'main', accountId: 'fixture-account', tokenId: 'fixture-token', tokenName: 'Fixture',
  } as const,
}

function keyRevision(provider: SavedProvider) {
  const source = ProviderCredentialSourceSchema.parse(provider.credentialSource)
  if (source.kind === 'echoflowsihub-app-oauth') throw new Error('Expected a key-backed provider')
  return source.keyRevision
}

function request(path: string, method: string, body?: unknown, remoteBrowser = false) {
  const url = new URL(path, 'http://127.0.0.1')
  const req = new Request(url, { method, body: JSON.stringify(body) })
  return handleApiRequest(req, url, { remoteBrowser })
}

async function saveFreeLogin(userId = 'fixture-account', key = 'sk-fixture', schemaVersion = 3, legacyAccountId?: string | null) {
  const root = getEchoFlowInternalDir(sandbox)
  const tokens = [{ id: 'fixture-token', name: 'Fixture', key }]
  const main = { userId, credential: 'token', managementToken: 'fixture-management', tokens }
  await fs.writeFile(join(root, 'echoflow-account.json'), JSON.stringify({
    schemaVersion, accounts: { main, dedicated: null },
  }))
  await fs.writeFile(join(root, 'echoflow-main-free.json'), JSON.stringify({
    schemaVersion: 1, deviceId: 'fixture-device', legacyAccountId,
    attest: { userId, key: 'dsk-fixture', savedAt: Date.now(), expiresAt: Date.now() + 3600000 },
  }))
}

async function saveSiHubLogin({ subject, bindingId, grantId }: EchoFlowSiHubSource) {
  await fs.writeFile(join(getEchoFlowInternalDir(sandbox), 'echoflowsihub-app-oauth.json'), JSON.stringify({
    schemaVersion: 1, issuer: ECHOFLOWSIHUB_OAUTH.issuer, clientId: ECHOFLOWSIHUB_OAUTH.client_id,
    subject, bindingId, grantId,
    accessToken: 'fixture-access', refreshToken: 'fixture-refresh', expiresAt: Date.now() + 3600000,
  }))
}

async function signInProvider(service: ProviderService, kind: 'free' | 'oauth', accountId: string, legacyAccountId?: string) {
  const signal = new AbortController().signal
  if (kind === 'free') {
    await saveFreeLogin(accountId, 'sk-' + accountId, 3, legacyAccountId)
    const source = { ...freeCatalog('main', 'next'), accountId: accountId === legacyAccountId ? undefined : accountId }
    return service.configureEchoFlowMainFree(source, 'main', signal, 'Free')
  }
  const source = { ...siHubCatalog('main', 'next'), subject: accountId, grantId: crypto.randomUUID() }
  await saveSiHubLogin(source)
  await service.configureEchoFlowSiHub(source, 'main', signal)
  return (await service.listProviders()).providers.find(({ credentialSource }) =>
    credentialSource?.kind === source.kind && credentialSource.subject === accountId)!.id
}

for (const action of ['activate', 'current', 'effort'] as const) {
  test.each(['free', 'legacy free', 'oauth'] as const)(action + ' rejects an unchanged %s row after switching accounts', async kind => {
    const service = new ProviderService()
    await service.addProvider({ ...draft, activateOnSave: true })
    // Both users have the same token ID. Device renewal retains the original
    // owner of a mapping saved before providers carried accountId.
    const owner = kind === 'legacy free' ? 'fixture-a' : undefined
    const signIn = (userId: string) => signInProvider(service, kind === 'oauth' ? 'oauth' : 'free', userId, owner)
    const id = await signIn('fixture-a')
    if (owner) {
      expect((await service.getProvider(id)).credentialSource).not.toHaveProperty('accountId')
      expect((await service.checkAuthStatus(id)).hasAuth).toBe(true)
    }
    if (action !== 'activate') await service.activateProvider(id)
    const user = new SettingsService()
    await user.updateUserSettings({ effort: 'low' })
    const expectedRevision = providerEditRevision(await service.getProvider(id))
    const replacement = await signIn('fixture-b')
    expect(replacement).not.toBe(id)
    expect(providerEditRevision(await service.getProvider(id))).toBe(expectedRevision)
    expect((await service.checkAuthStatus(id)).hasAuth).toBe(false)
    expect((await service.checkAuthStatus(replacement)).hasAuth).toBe(true)

    const files = [indexPath, join(getEchoFlowInternalDir(sandbox), 'settings.json'), join(sandbox, 'settings.json')]
    const snapshot = () => Promise.all(files.map(path => fs.readFile(path)))
    const before = await snapshot()
    const writes = {
      activate: ['/api/providers/' + id + '/activate', 'POST', { selectModelId: 'next' }],
      current: ['/api/models/current', 'PUT', { expectedProviderId: id, modelId: 'next' }],
      effort: ['/api/effort', 'PUT', { expectedProviderId: id, level: 'high' }],
    } as const
    const [path, method, body] = writes[action]
    for (const remote of [true, false]) {
      const result = await request(path, method, { ...body, expectedRevision }, remote)
      expect(result.status).toBe(409)
      expect(await result.json()).toMatchObject({ error: kind === 'oauth' ? 'grant_changed' : 'CONFLICT' })
      expect(await snapshot()).toEqual(before)
    }
    if (owner) {
      await saveFreeLogin(owner, 'sk-' + owner, 3, owner)
      expect((await new ProviderService().checkAuthStatus(id)).hasAuth).toBe(true)
      expect((await request(path, method, { ...body, expectedRevision }, true)).status).toBe(200)
    }
  })
}

test.each(['free', 'oauth'] as const)('bound effort rechecks the %s login at publication even for an older caller', async kind => {
  const service = new ProviderService()
  await service.addProvider(draft)
  const id = await signInProvider(service, kind, 'fixture-a')
  await service.activateProvider(id)
  const user = new SettingsService()
  await user.updateUserSettings({ effort: 'low' })
  const login = join(getEchoFlowInternalDir(sandbox), kind === 'free' ? 'echoflow-account.json' : 'echoflowsihub-app-oauth.json')
  const write = fs.writeFile
  const staged = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
    await write(...args)
    if (String(args[0]).startsWith(join(sandbox, 'settings.json.tmp.'))) await fs.unlink(login)
  })
  try {
    const response = await request('/api/effort', 'PUT', { level: 'high', expectedProviderId: id }, true)
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: kind === 'free' ? 'CONFLICT' : 'grant_changed' })
    expect((await user.getUserSettings()).effort).toBe('low')
  } finally {
    staged.mockRestore()
  }
  expect((await request('/api/effort', 'PUT', { level: 'medium' })).status).toBe(200)
  expect((await user.getUserSettings()).effort).toBe('medium')
})

test.each(['lock', 'publish'] as const)('free selection rejects a device credential expiring at %s', async phase => {
  const service = new ProviderService()
  const id = await service.configureEchoFlowMainFree(freeCatalog('main', 'next'), 'main', new AbortController().signal, 'Free')
  await saveFreeLogin()
  await service.activateProvider(id)
  const before = await service.getManagedSettings()
  const device = join(getEchoFlowInternalDir(sandbox), 'echoflow-main-free.json')
  const { attest } = JSON.parse(await fs.readFile(device, 'utf8'))
  const clock = spyOn(Date, 'now')
  const readFile = fs.readFile
  const read = spyOn(fs, 'readFile').mockImplementation(new Proxy(readFile, {
    async apply(fn, receiver, args) {
      const contents = await Reflect.apply(fn, receiver, args)
      if (phase === 'lock' && args[0] === indexPath && existsSync(indexPath + '.lock')) {
        clock.mockReturnValue(attest.expiresAt)
      }
      return contents
    },
  }))
  let staged = false
  try {
    await expect(service.setCurrentModel('next', id, () => {
      staged = true
      if (phase === 'publish') clock.mockReturnValue(attest.expiresAt)
    })).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT' })
    expect(staged).toBe(phase === 'publish')
  } finally {
    read.mockRestore()
    clock.mockRestore()
  }
  expect(await service.getManagedSettings()).toEqual(before)
})

test('legacy free selections without accountId still require a complete matching local key', async () => {
  const service = new ProviderService()
  const source = { ...freeCatalog('main', 'next'), accountId: undefined }
  const id = await service.configureEchoFlowMainFree(source, 'main', new AbortController().signal, 'Free')
  await saveFreeLogin('fixture-account', 'sk-fixture', 2)
  expect((await request('/api/providers/' + id + '/activate', 'POST')).status).toBe(200)
  await saveFreeLogin('fixture-account', 'sk-****')
  const response = await request('/api/models/current', 'PUT', { expectedProviderId: id, modelId: 'next' })
  expect(response.status).toBe(409)
  await expect(service.activateProvider(id, undefined, 'next')).rejects.toMatchObject({ statusCode: 409 })
  expect((await service.getManagedSettings()).model).toBe('main')
})

test('an unbound legacy effort write stays independent of an unsupported provider index', async () => {
  const { id } = await new ProviderService().addProvider(draft)
  const future = JSON.stringify({ schemaVersion: 999, providers: [], activeId: null })
  await fs.writeFile(indexPath, future)
  expect((await request('/api/effort', 'PUT', { level: 'medium' })).status).toBe(200)
  expect((await request('/api/effort', 'PUT', { level: 'high', expectedProviderId: id })).ok).toBe(false)
  expect((await new SettingsService().getUserSettings()).effort).toBe('medium')
  expect(await fs.readFile(indexPath, 'utf8')).toBe(future)
})

test.each(['paid', 'free', 'custom'] as const)('default writes pin the listed %s revision on the host and paired clients', async kind => {
  const service = new ProviderService()
  const id = kind === 'free'
    ? await service.configureEchoFlowMainFree(freeCatalog('main', 'next'), 'main', new AbortController().signal, 'Free')
    : (await service.addProvider(kind === 'paid' ? accountProvider : draft)).id
  if (kind === 'free') await saveFreeLogin()
  await service.activateProvider(id)
  const revision = async (remote: boolean) => {
    const list = await (await request('/api/providers', 'GET', undefined, remote)).json()
    const row = list.providers[0]
    if (remote) {
      expect(row).not.toHaveProperty('credentialSource')
      expect(row.apiKey).toBe('')
    }
    expect(row.editRevision).toMatch(/^[0-9a-f]{64}$/)
    return row.editRevision as string
  }
  const stale = await revision(false)
  expect(await revision(true)).toBe(stale)
  const { tokenId, accountId } = accountProvider.credentialSource
  if (kind === 'custom') await service.updateProvider(id, { apiKey: 'replacement' })
  else await service.updateEchoFlowAccountTokenKey('main', tokenId, accountId, 'replacement')
  const current = await revision(true)
  expect(current).not.toBe(stale)
  const index = await fs.readFile(indexPath)
  const managed = await service.getManagedSettings()
  const user = new SettingsService()
  const settings = await user.getUserSettings()
  const writes = [
    ['/api/providers/' + id + '/activate', 'POST', { selectModelId: 'next' }],
    ['/api/models/current', 'PUT', { modelId: 'next', expectedProviderId: id }],
    ['/api/effort', 'PUT', { level: 'high', expectedProviderId: id }],
    ['/api/effort', 'PUT', { level: 'high' }],
  ] as const
  for (const remote of [true, false]) {
    for (const [path, method, body] of writes) {
      const response = await request(path, method, { ...body, expectedRevision: stale }, remote)
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ error: 'CONFLICT' })
    }
  }
  expect(await fs.readFile(indexPath)).toEqual(index)
  expect(await service.getManagedSettings()).toEqual(managed)
  expect(await user.getUserSettings()).toEqual(settings)
  for (const [path, method, body] of writes) {
    const response = await request(path, method, { ...body, expectedRevision: current }, true)
    expect(response.status).toBe(200)
    expect(await response.text()).not.toContain(current)
  }
  expect(await service.getManagedSettings()).toMatchObject({ model: 'next' })
  expect(await user.getUserSettings()).toMatchObject({ effort: 'high' })
  expect(await revision(false)).toBe(current)
})

test('selection rejects malformed revisions before writing even without an expected provider ID', async () => {
  const service = new ProviderService()
  const { id } = await service.addProvider({ ...draft, activateOnSave: true })
  const index = await fs.readFile(indexPath)
  const managed = await service.getManagedSettings()
  for (const expectedRevision of [null, true, {}, '', 'a'.repeat(63), 'F'.repeat(64)]) {
    for (const response of [
      await request('/api/providers/' + id + '/activate', 'POST', { selectModelId: 'bad', expectedRevision }),
      await request('/api/models/current', 'PUT', { modelId: 'bad', expectedRevision }),
      await request('/api/effort', 'PUT', { level: 'high', expectedRevision }),
    ]) {
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: 'BAD_REQUEST' })
    }
  }
  expect(await fs.readFile(indexPath)).toEqual(index)
  expect(await service.getManagedSettings()).toEqual(managed)
  expect((await new SettingsService().getUserSettings()).effort).toBeUndefined()
})

test.each(['activate', 'current'])('%s checks the revision again after the provider write lease is acquired', async action => {
  const service = new ProviderService()
  const { id } = await service.addProvider({ ...accountProvider, activateOnSave: true })
  const before = await service.getManagedSettings()
  const expectedRevision = providerEditRevision(await service.getProvider(id))
  const { accountId, tokenId } = accountProvider.credentialSource
  const snapshot = await service.readSelectionTarget(id)
  const trap = spyOn(ProviderService.prototype, 'readSelectionTarget').mockImplementation(async () => {
    await service.updateEchoFlowAccountTokenKey('main', tokenId, accountId, 'replacement')
    return snapshot
  })
  try {
    const response = action === 'activate'
      ? await request('/api/providers/' + id + '/activate', 'POST', { selectModelId: 'bad', expectedRevision })
      : await request('/api/models/current', 'PUT', { modelId: 'bad', expectedProviderId: id, expectedRevision })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: 'CONFLICT' })
  } finally {
    trap.mockRestore()
  }
  expect((await service.getProvider(id)).apiKey).toBe('replacement')
  expect(await service.getManagedSettings()).toEqual(before)
})

test.each(['main', 'personal', 'legacy'] as const)('ordinary edits preserve %s key ownership and the original destination', async kind => {
  const service = new ProviderService()
  const source = kind === 'main' ? accountProvider.credentialSource : {
    kind: 'echoflow-token' as const, endpoint: 'dedicated' as const, personal: true as const,
    tokenId: 'personal', tokenName: 'Fixture',
  }
  const baseUrl = kind === 'legacy' ? 'https://legacy.invalid' : ECHOFLOW_BASE_URLS[source.endpoint]
  const original = await service.addProvider({ ...accountProvider, baseUrl, credentialSource: source, activateOnSave: true })
  const path = '/api/providers/' + original.id
  const models = { ...draft.models, main: 'edited' }
  const edit = await request(path, 'PUT', { name: 'Edited', models, baseUrl, apiKey: original.apiKey, credentialSource: source })
  expect(edit.status).toBe(200)
  expect((await request(path, 'PUT', { notes: 'paired edit', apiKey: '' }, true)).status).toBe(200)
  expect(await service.getProvider(original.id)).toMatchObject({
    baseUrl, models: { main: 'edited' }, notes: 'paired edit', apiKey: original.apiKey, credentialSource: source,
  })
  const before = await fs.readFile(indexPath)
  const managed = await service.getManagedSettings()
  const expectedRevision = providerEditRevision(await service.getProvider(original.id))
  const destination = 'https://redirect.invalid'
  const image = { model: 'image', baseUrl: destination }
  for (const input of [
    { baseUrl: destination }, { apiKey: 'replacement' }, { apiKey: '' },
    { apiKey: 'replacement', baseUrl, credentialSource: source, expectedRevision },
    { credentialSource: null, baseUrl: destination }, { credentialSource: null },
    { credentialSource: { ...source, tokenId: 'other' } },
    { baseUrl: destination, apiKey: original.apiKey, credentialSource: source },
    { runtimeKind: 'openai_oauth' },
    { imageGeneration: image }, { imageGeneration: { ...image, apiKey: original.apiKey } },
  ]) {
    const response = await request(path, 'PUT', input)
    expect(response.status).toBe(400)
    expect(await response.text()).not.toContain(original.apiKey)
  }
  const paired = await request(path, 'PUT', { baseUrl: destination, apiKey: 'replacement' }, true)
  expect(paired.status).toBe(400)
  const combined = await request('/api/providers/settings', 'POST', {
    id: original.id, input: { apiKey: 'replaced', activateOnSave: true }, changes: [{ key: 'other', value: 'bad' }],
  })
  expect(combined.status).toBe(400)
  expect(await fs.readFile(indexPath)).toEqual(before)
  expect(await service.getManagedSettings()).toEqual(managed)
  const separate = await request(path, 'PUT', { imageGeneration: { ...image, apiKey: 'separate-image-key' } })
  expect(separate.status).toBe(200)
})

test('generic editors cannot create or attach an account binding to a manually keyed provider', async () => {
  const service = new ProviderService()
  const { id } = await service.addProvider(draft)
  const before = await fs.readFile(indexPath)
  for (const remote of [false, true]) {
    expect((await request('/api/providers', 'POST', accountProvider, remote)).status).toBe(400)
    expect((await request('/api/providers/' + id, 'PUT', {
      credentialSource: accountProvider.credentialSource,
    }, remote)).status).toBe(400)
  }
  expect((await request('/api/providers/settings', 'POST', {
    input: accountProvider, changes: [{ key: 'other', value: 'bad' }],
  })).status).toBe(400)
  expect(await fs.readFile(indexPath)).toEqual(before)
  const ordinary = await request('/api/providers/' + id, 'PUT', { apiKey: 'changed', baseUrl: 'https://changed.invalid' })
  expect(ordinary.status).toBe(200)
  expect(await service.getProvider(id)).toMatchObject({ apiKey: 'changed', baseUrl: 'https://changed.invalid' })
})

test.each(['main', 'dedicated', 'personal'] as const)('a %s key process stays pinned across default changes and rejects external key replacement', async kind => {
  const service = new ProviderService()
  const endpoint = kind === 'main' ? 'main' : 'dedicated'
  const provider = await service.addProvider({
    ...accountProvider, baseUrl: ECHOFLOW_BASE_URLS[endpoint], activateOnSave: true,
    apiFormat: kind === 'dedicated' ? 'openai_chat' : 'anthropic',
    credentialSource: {
      ...accountProvider.credentialSource, endpoint,
      ...(kind === 'personal' && { personal: true as const, accountId: undefined }),
    },
  })
  const capture: { binding?: ProviderProcessBinding } = {}
  const { env } = await service.resolveProcessProvider(provider.id, capture)
  try {
    expect(env.ANTHROPIC_API_KEY).toBe('proxy-managed')
    const reference = new URL(env.ANTHROPIC_BASE_URL!).pathname.split('/').at(-1)!
    expect(reference).toStartWith('~process-')
    const next = await service.addProvider({ ...draft, apiKey: 'other', activateOnSave: true })
    expect((await service.getProviderForProxy())?.id).toBe(next.id)
    await service.updateProvider(provider.id, { notes: 'same binding' })
    expect(await service.getProviderForProxy(reference)).toMatchObject({ id: provider.id, apiKey: provider.apiKey })
    const index = JSON.parse(await fs.readFile(indexPath, 'utf8'))
    // A legacy writer can replace a key in place without adding a keyRevision.
    index.providers[0].apiKey = 'replaced-by-peer'
    await fs.writeFile(indexPath, JSON.stringify(index))
    if (kind === 'personal') expect(await service.getProviderForProxy(reference)).toBeNull()
    else expect(await capture.binding!.prepareKeyRefresh()).toBeUndefined()
    expect(capture.binding!.controller.signal.aborted).toBe(true)
    expect(await service.getProviderForProxy(reference)).toBeNull()
  } finally {
    capture.binding?.controller.abort()
  }
})

test('an old bound channel with a cleared key cannot authenticate via a proxy placeholder or the default', async () => {
  const service = new ProviderService()
  const { id } = await service.addProvider({ ...accountProvider, apiFormat: 'openai_chat', apiKey: '' })
  await service.addProvider({ ...draft, activateOnSave: true })
  expect(await service.checkAuthStatus(id)).toMatchObject({ hasAuth: false, source: 'none' })
  expect(await service.getProviderForProxy(id)).toBeNull()
  const capture: { binding?: ProviderProcessBinding } = {}
  try {
    await expect(service.resolveProcessProvider(id, capture)).rejects.toMatchObject({ statusCode: 400 })
    expect(capture.binding).toBeUndefined()
  } finally {
    capture.binding?.controller.abort()
  }
})

test('a bound key rotation republishes active image credentials without changing the selected model', async () => {
  const service = new ProviderService()
  const provider = await service.addProvider({
    ...accountProvider, activateOnSave: true, imageGeneration: { model: 'image', protocol: 'openai_images' },
  })
  await service.setCurrentModel('chosen', provider.id)
  expect(Object.values((await service.getManagedSettings()).env as object)).toContain(provider.apiKey)
  const { accountId, tokenId } = accountProvider.credentialSource
  await service.updateEchoFlowAccountTokenKey('main', tokenId, accountId, 'replacement-image-key')
  const settings = await service.getManagedSettings()
  expect(settings.model).toBe('chosen')
  expect(Object.values(settings.env as object)).not.toContain(provider.apiKey)
  expect(Object.values(settings.env as object)).toContain('replacement-image-key')
})

test.each(['main', 'dedicated'] as const)('a %s key reset versions only the matching account and endpoint', async endpoint => {
  const service = new ProviderService()
  const source = { ...accountProvider.credentialSource, endpoint }
  const input = { ...accountProvider, baseUrl: ECHOFLOW_BASE_URLS[endpoint], credentialSource: source }
  const paid = await service.addProvider(input)
  const otherEndpoint = endpoint === 'main' ? 'dedicated' : 'main'
  const unrelated = [
    await service.addProvider({ ...input, credentialSource: { ...source, accountId: 'other' } }),
    await service.addProvider({ ...input, credentialSource: { ...source, tokenId: 'another-key' } }),
    await service.addProvider({ ...input, credentialSource: { ...source, accountId: undefined } }),
    await service.addProvider({ ...input, credentialSource: { ...source, personal: true } }),
    await service.addProvider({ ...input, baseUrl: 'https://edited.invalid', apiKey: 'manual-fixture' }),
    await service.addProvider({
      ...input, baseUrl: ECHOFLOW_BASE_URLS[otherEndpoint], credentialSource: { ...source, endpoint: otherEndpoint },
    }),
  ]
  const free = await service.configureEchoFlowMainFree(freeCatalog('free'), 'free', new AbortController().signal, 'Free')
  const before = await service.getProvider(free)
  await service.updateEchoFlowAccountTokenKey(endpoint, source.tokenId, source.accountId, 'rotated-fixture')
  const saved = await new ProviderService().getProvider(paid.id)
  expect(saved.apiKey).toBe('rotated-fixture')
  expect(keyRevision(saved)).toBeString()
  expect(keyRevision(saved)).not.toBe(keyRevision(paid))
  for (const entry of unrelated) {
    const current = await service.getProvider(entry.id)
    expect(current.apiKey).toBe(entry.apiKey)
    expect(current.credentialSource).toEqual(entry.credentialSource)
  }
  const after = await service.getProvider(free)
  if (endpoint === 'main') {
    expect(keyRevision(after)).toBeString()
    expect(providerEditRevision(after)).not.toBe(providerEditRevision(before))
    expect(accountProxyRevision(after)).not.toBe(accountProxyRevision(before))
    expect(JSON.stringify(after)).not.toContain('rotated-fixture')
  } else {
    expect(after).toEqual(before)
  }
})

test('only a proven original owner rotates a legacy free binding after a key reset', async () => {
  const service = new ProviderService()
  const source = { ...freeCatalog('free'), accountId: undefined, extra: 'keep' }
  const id = await service.configureEchoFlowMainFree(source, 'free', new AbortController().signal, 'Free')
  const before = await service.getProvider(id)
  const capture: { binding?: ProviderProcessBinding } = {}
  await service.resolveProcessProvider(id, capture)
  try {
    const rotate = (account: string) => service.updateEchoFlowAccountTokenKey('main', source.tokenId, account, 'sk-new')
    await saveFreeLogin('fixture-b', 'sk-new', 3, null)
    await rotate('fixture-b')
    expect(await service.getProvider(id)).toEqual(before)
    await saveFreeLogin('fixture-b', 'sk-new', 3, 'fixture-a')
    await rotate('fixture-b')
    await service.updateEchoFlowAccountTokenKey('dedicated', source.tokenId, 'fixture-a', 'sk-new')
    expect(await service.getProvider(id)).toEqual(before)
    expect(capture.binding?.controller.signal.aborted).toBe(false)

    const paid = await service.addProvider({
      ...accountProvider, activateOnSave: true, credentialSource: { ...accountProvider.credentialSource, accountId: 'fixture-a' },
    })
    await saveFreeLogin('fixture-a', 'sk-new', 3, 'fixture-a')
    expect(capture.binding?.controller.signal.aborted).toBe(false)
    const account = join(getEchoFlowInternalDir(sandbox), 'echoflow-account.json')
    const read = spyOn(fs, 'readFile')
    try {
      await withJsonFileLease(account, () => rotate('fixture-a'))
      expect(read.mock.calls.some(([file]) => file === account)).toBe(false)
    } finally {
      read.mockRestore()
    }
    expect((await service.getProvider(paid.id)).apiKey).toBe('sk-new')
    const saved = await new ProviderService().getProvider(id)
    expect(keyRevision(saved)).toBeString()
    expect(providerEditRevision(saved)).not.toBe(providerEditRevision(before))
    expect(accountProxyRevision(saved)).not.toBe(accountProxyRevision(before))
    expect(saved.credentialSource).toMatchObject({ extra: 'keep' })
    expect(JSON.stringify(saved)).not.toContain('sk-new')
    expect(capture.binding?.controller.signal.aborted).toBe(true)
  } finally {
    capture.binding?.controller.abort()
  }
})

test('free key revisions survive sync and selection and stay with the old token after an application key rebuild', async () => {
  const service = new ProviderService()
  const signal = new AbortController().signal
  const source = { ...freeCatalog('first', 'second'), keyRevision: crypto.randomUUID(), extra: 'keep' }
  const id = await service.configureEchoFlowMainFree(source, 'first', signal, 'Free')
  const before = await service.getProvider(id)
  expect(keyRevision(before)).not.toBe(source.keyRevision)
  await service.updateEchoFlowAccountTokenKey('main', source.tokenId, source.accountId, 'free-only-fixture')
  const saved = await new ProviderService().getProvider(id)
  const revision = keyRevision(saved)
  expect(revision).toBeString()
  expect(revision).not.toBe(keyRevision(before))
  expect(JSON.stringify(saved)).not.toContain('free-only-fixture')
  await service.configureEchoFlowMainFree(source, 'first', signal, undefined, 'sync')
  await service.configureEchoFlowMainFree(source, 'second', signal, undefined, 'select')
  expect(await service.getProvider(id)).toMatchObject({
    models: { main: 'second' }, credentialSource: { keyRevision: revision, extra: 'keep' },
  })
  const rebuilt = await service.configureEchoFlowMainFree({ ...source, tokenId: 'new' }, 'first', signal, undefined, 'sync')
  expect(rebuilt).not.toBe(id)
  await service.updateEchoFlowAccountTokenKey('main', 'new', source.accountId, 'new-fixture')
  expect(keyRevision(await service.getProvider(rebuilt))).not.toBe(revision)
  expect(keyRevision(await service.getProvider(id))).toBe(revision)
})

test('a call key reset skips a future source that happens to carry the same token fields', async () => {
  const service = new ProviderService()
  const { accountId, tokenId } = accountProvider.credentialSource
  await service.addProvider(accountProvider)
  const index = JSON.parse(await fs.readFile(indexPath, 'utf8'))
  index.providers[0].credentialSource.kind = 'future-source'
  await fs.writeFile(indexPath, JSON.stringify(index))
  const before = await fs.readFile(indexPath)
  await service.updateEchoFlowAccountTokenKey('main', tokenId, accountId, 'new-fixture')
  expect(await fs.readFile(indexPath)).toEqual(before)
})

test('a personal key replacement versions the existing provider without trusting the input revision', async () => {
  const service = new ProviderService()
  const signal = new AbortController().signal
  const source = {
    kind: 'echoflow-token' as const, endpoint: 'dedicated' as const, personal: true as const,
    tokenId: 'personal', tokenName: 'Fixture', keyRevision: crypto.randomUUID(), extra: 'keep',
  }
  const input = { ...accountProvider, apiFormat: 'openai_chat' as const, baseUrl: ECHOFLOW_BASE_URLS.dedicated, credentialSource: source }
  const id = await service.configureEchoFlowKey(input, signal)
  const before = await service.getProvider(id)
  expect(keyRevision(before)).not.toBe(source.keyRevision)
  const change = { ...input, apiKey: 'replacement-fixture' }
  const expected = { providerId: id, expectedRevision: providerEditRevision(before) }
  await expect(service.configureEchoFlowKey({
    ...change, credentialSource: { ...source, personal: undefined, accountId: 'fixture-account' },
  }, signal, expected)).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT' })
  expect(await service.configureEchoFlowKey(change, signal)).toBe(id)
  await expect(service.configureEchoFlowKey(input, signal, expected)).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT' })
  const revision = keyRevision(await service.getProvider(id))
  expect(revision).toBeString()
  expect(revision).not.toBe(keyRevision(before))
  expect(revision).not.toBe(source.keyRevision)
  expect(await service.configureEchoFlowKey({ ...change, models: { ...input.models, main: 'changed' } }, signal)).toBe(id)
  expect(await service.getProvider(id)).toMatchObject({
    models: { main: 'changed' }, credentialSource: { keyRevision: revision, extra: 'keep' },
  })
})

test('an application key save prefers its owner over a matching legacy row and isolates a rebuilt key', async () => {
  const service = new ProviderService()
  const signal = new AbortController().signal
  const input = { ...accountProvider, apiFormat: 'openai_chat' as const }
  const legacy = await service.addProvider({
    ...input, credentialSource: { ...input.credentialSource, accountId: undefined },
  })
  const owned = await service.addProvider(input)
  expect(await service.configureEchoFlowKey(input, signal)).toBe(owned.id)
  const replacement = { ...input, apiKey: 'rotated-fixture' }
  expect(await service.configureEchoFlowKey(replacement, signal)).toBe(owned.id)
  const rotated = await service.getProvider(owned.id)
  expect(keyRevision(rotated)).toBeString()
  const rebuilt = await service.configureEchoFlowKey({
    ...input, apiKey: 'rebuilt-fixture', credentialSource: { ...input.credentialSource, tokenId: 'new' },
  }, signal)
  expect(rebuilt).not.toBe(owned.id)
  expect(rebuilt).not.toBe(legacy.id)
  expect(await service.getProvider(owned.id)).toEqual(rotated)
  expect((await service.getProvider(legacy.id)).apiKey).toBe(legacy.apiKey)
  expect((await service.getProvider(legacy.id)).credentialSource).not.toHaveProperty('accountId')
})

test('legacy provider writes preserve host key revisions and unknown fields until the bound key changes', async () => {
  const service = new ProviderService()
  const forged = { ...accountProvider.credentialSource, keyRevision: crypto.randomUUID() }
  const input = { ...accountProvider, apiFormat: 'openai_chat' as const, credentialSource: forged }
  expect(CreateProviderSchema.parse(input).credentialSource).not.toHaveProperty('keyRevision')
  expect(UpdateProviderSchema.parse(input).credentialSource).not.toHaveProperty('keyRevision')
  const { id } = await service.addProvider(input)
  expect(keyRevision(await service.getProvider(id))).not.toBe(forged.keyRevision)
  const index = JSON.parse(await fs.readFile(indexPath, 'utf8'))
  const source = index.providers[0].credentialSource
  source.futureSource = { keep: true }
  delete source.keyRevision
  await fs.writeFile(indexPath, JSON.stringify(index))
  await expect(service.updateProvider(id, { apiKey: 'next-fixture' })).rejects.toMatchObject({ statusCode: 400 })
  const bind = async (apiKey: string) => service.updateProvider(id, {
    apiKey, baseUrl: input.baseUrl, credentialSource: forged, expectedRevision: providerEditRevision(await service.getProvider(id)),
  })
  const saved = await bind('next-fixture')
  const revision = keyRevision(saved)
  expect(revision).toBeString()
  expect(revision).not.toBe(forged.keyRevision)
  const same = await bind(saved.apiKey)
  expect(same.credentialSource).toMatchObject({ keyRevision: revision, futureSource: { keep: true } })
  const capture: { binding?: ProviderProcessBinding } = {}
  await service.resolveProcessProvider(id, capture)
  try {
    const changed = await bind('third-fixture')
    expect(keyRevision(changed)).toBeString()
    expect(keyRevision(changed)).not.toBe(revision)
    expect(keyRevision(changed)).not.toBe(forged.keyRevision)
    expect(changed.credentialSource).toMatchObject({ futureSource: { keep: true } })
    expect(capture.binding?.controller.signal.aborted).toBe(true)
  } finally {
    capture.binding?.controller.abort()
  }
})

test('a queued key reset cannot overwrite a replacement login with the same account and token IDs', async () => {
  const service = new ProviderService()
  const { accountId, tokenId } = accountProvider.credentialSource
  const provider = await service.addProvider(accountProvider)
  const other = await service.addProvider({
    ...accountProvider, name: 'Other', credentialSource: { ...accountProvider.credentialSource, accountId: 'other' },
  })
  const previous = new AbortController()
  const replacement = service.updateEchoFlowAccountTokenKey('main', tokenId, accountId, 'current-fixture')
  const stale = service.updateEchoFlowAccountTokenKey('main', tokenId, accountId, 'stale-fixture', previous.signal)
  previous.abort()
  await Promise.all([replacement, expect(stale).rejects.toMatchObject({ name: 'AbortError' })])
  expect(await service.getProvider(provider.id)).toMatchObject({ apiKey: 'current-fixture', credentialSource: provider.credentialSource })
  expect(await service.getProvider(other.id)).toMatchObject({ apiKey: other.apiKey, credentialSource: other.credentialSource })
})

test('a key reset cancelled during staging cannot publish a key from the previous login', async () => {
  const service = new ProviderService()
  const { accountId, tokenId } = accountProvider.credentialSource
  const provider = await service.addProvider(accountProvider)
  await service.configureEchoFlowMainFree(freeCatalog('free'), 'free', new AbortController().signal, 'Free')
  const before = await fs.readFile(indexPath)
  const version = new AbortController()
  const writeFile = fs.writeFile
  const staged = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
    await writeFile(...args)
    if (String(args[0]).startsWith(indexPath + '.tmp.')) version.abort()
  })
  try {
    await expect(service.updateEchoFlowAccountTokenKey('main', tokenId, accountId, 'stale-fixture', version.signal))
      .rejects.toMatchObject({ name: 'AbortError' })
  } finally {
    staged.mockRestore()
  }
  expect(version.signal.aborted).toBe(true)
  expect(await fs.readFile(indexPath)).toEqual(before)
  expect((await service.getProvider(provider.id)).apiKey).toBe(provider.apiKey)
})

test('a replaced login cannot revoke the current free process during the locked index read', async () => {
  const service = new ProviderService()
  const source = freeCatalog('free')
  const id = await service.configureEchoFlowMainFree(source, 'free', new AbortController().signal, 'Free')
  const capture: { binding?: ProviderProcessBinding } = {}
  await service.resolveProcessProvider(id, capture)
  const version = new AbortController()
  try {
    const readFile = fs.readFile
    const read = spyOn(fs, 'readFile').mockImplementation(new Proxy(readFile, {
      async apply(fn, receiver, args) {
        const bytes = await Reflect.apply(fn, receiver, args)
        if (args[0] === indexPath) version.abort()
        return bytes
      },
    }))
    try {
      await expect(service.updateEchoFlowAccountTokenKey('main', source.tokenId, source.accountId, 'stale-fixture', version.signal))
        .rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      read.mockRestore()
    }
    expect(version.signal.aborted).toBe(true)
    expect(capture.binding?.controller.signal.aborted).toBe(false)
    await service.updateEchoFlowAccountTokenKey('main', source.tokenId, source.accountId, 'current-fixture')
    expect(capture.binding?.controller.signal.aborted).toBe(true)
    expect((await service.getProvider(id)).apiKey).toBe('')
  } finally {
    capture.binding?.controller.abort()
  }
})

const retiredFreeModel = { statusCode: 409, code: 'model_unavailable' }

test.each(['baseUrl', 'presetId'] as const)('main free never reuses an active historical %s for the same account and token', async field => {
  const service = new ProviderService()
  const signal = new AbortController().signal
  const source = freeCatalog('first', 'second')
  const historicalId = await service.configureEchoFlowMainFree(source, 'first', signal, 'Historical')
  await saveFreeLogin()
  await service.activateProvider(historicalId)
  const index = JSON.parse(await fs.readFile(indexPath, 'utf8'))
  const historical = index.providers[0]
  historical[field] = field === 'baseUrl' ? 'https://custom.invalid' : 'custom'
  historical.credentialSource.keyRevision = crypto.randomUUID()
  historical.extra = { retained: true }
  await fs.writeFile(indexPath, JSON.stringify(index))
  const settings = await service.getManagedSettings()

  await expect(service.configureEchoFlowMainFree(source, 'second', signal, 'Station', 'sync', { providerId: historicalId }))
    .rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT' })
  const id = await service.configureEchoFlowMainFree(source, 'second', signal, 'Station', 'sync')
  expect(id).not.toBe(historicalId)
  const current = await service.getProvider(id)
  expect(current).toMatchObject({
    name: 'Station', presetId: 'echoflowai', baseUrl: ECHOFLOW_MAIN_FREE_BASE_URL,
    models: { main: 'second' }, credentialSource: source,
  })
  expect(current).not.toHaveProperty('extra')
  expect(keyRevision(current)).toBeUndefined()
  // The historical row remains active and first in the list. Only the second
  // row is a station provider, including after reopening the store.
  const reopened = new ProviderService()
  expect(await reopened.configureEchoFlowMainFree(source, 'first', signal, undefined, 'select')).toBe(id)
  expect((await reopened.getProvider(id)).models.main).toBe('first')
  const saved = JSON.parse(await fs.readFile(indexPath, 'utf8'))
  expect(saved.providers).toHaveLength(2)
  expect(saved.providers[0]).toEqual(historical)
  expect(saved.activeId).toBe(historicalId)
  expect(await reopened.getManagedSettings()).toEqual(settings)
})

test.each(['free', 'paid'] as const)('a targeted %s update cannot recreate a provider deleted ahead of it', async kind => {
  const service = new ProviderService()
  const signal = new AbortController().signal
  const save = (expected?: ExpectedEchoFlowProvider) => kind === 'free'
    ? service.configureEchoFlowMainFree(freeCatalog('main'), 'main', signal, 'Free', 'sync', expected)
    : service.configureEchoFlowKey({ ...accountProvider, apiFormat: 'openai_chat' }, signal, expected)
  const providerId = await save()
  const deleted = service.deleteProvider(providerId)
  const stale = save({ providerId })
  await Promise.all([deleted, expect(stale).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT' })])
  expect((await service.listProviders()).providers).toHaveLength(0)
})

test.each(['free', 'paid'] as const)('a targeted %s update checks the saved binding and revision under the write lease', async kind => {
  const service = new ProviderService()
  const signal = new AbortController().signal
  const { accountId, tokenId } = accountProvider.credentialSource
  const source = freeCatalog('main', 'next')
  const save = (expected?: ExpectedEchoFlowProvider, owner: string = accountId) => kind === 'free'
    ? service.configureEchoFlowMainFree({ ...source, accountId: owner }, 'main', signal, 'Free', 'sync', expected)
    : service.configureEchoFlowKey({
      ...accountProvider, apiKey: 'sk-new', apiFormat: 'openai_chat',
      credentialSource: { ...accountProvider.credentialSource, accountId: owner },
    }, signal, expected)
  const providerId = kind === 'free' ? await save() : (await service.addProvider(accountProvider)).id
  const expectedRevision = providerEditRevision(await service.getProvider(providerId))
  const rotated = service.updateEchoFlowAccountTokenKey('main', tokenId, accountId, 'sk-new')
  const stale = save({ providerId, expectedRevision })
  const conflict = { statusCode: 409, code: 'CONFLICT' }
  await Promise.all([rotated, expect(stale).rejects.toMatchObject(conflict)])
  const before = await fs.readFile(indexPath)
  const current = { providerId, expectedRevision: providerEditRevision(await service.getProvider(providerId)) }
  await expect(save(current, 'other')).rejects.toMatchObject(conflict)
  await expect(save({ providerId, expectedRevision: '' })).rejects.toMatchObject(conflict)
  expect(await fs.readFile(indexPath)).toEqual(before)
  expect(await save(current)).toBe(providerId)
})

test.each(['free', 'paid'] as const)('duplicate main %s bindings require an active match before overwriting a model', async kind => {
  const service = new ProviderService()
  const signal = new AbortController().signal
  await service.addProvider({ ...draft, activateOnSave: true })
  const source = freeCatalog('first', 'second')
  const save = (main: string, expected?: ExpectedEchoFlowProvider) => kind === 'free'
    ? service.configureEchoFlowMainFree(source, main, signal, undefined, 'select', expected)
    : service.configureEchoFlowKey({
      ...accountProvider, apiFormat: 'openai_chat', models: { ...draft.models, main },
    }, signal, expected)
  const first = await save('first')
  const index = JSON.parse(await fs.readFile(indexPath, 'utf8'))
  const original = index.providers.find((provider: SavedProvider) => provider.id === first)
  const second = crypto.randomUUID()
  index.providers.push({ ...original, id: second, name: 'Other binding' })
  index.providerOrder.push(second)
  await fs.writeFile(indexPath, JSON.stringify(index))
  const before = await fs.readFile(indexPath)
  const settings = await service.getManagedSettings()
  const conflict = { statusCode: 409, code: 'CONFLICT' }
  await expect(save('second')).rejects.toMatchObject(conflict)
  if (kind === 'free') {
    await expect(service.configureEchoFlowMainFree(source, 'second', signal, 'Ambiguous', 'sync')).rejects.toMatchObject(conflict)
  }
  expect(await fs.readFile(indexPath)).toEqual(before)
  expect(await service.getManagedSettings()).toEqual(settings)

  if (kind === 'free') await saveFreeLogin()
  await service.activateProvider(second)
  expect(await save('second')).toBe(second)
  expect((await service.getProvider(first)).models.main).toBe('first')
  expect((await service.getProvider(second)).models.main).toBe('second')
  expect(await service.getManagedSettings()).toMatchObject({ model: 'second' })
  expect((await service.listProviders()).providers).toHaveLength(3)
  expect(await save('second', { providerId: first })).toBe(first)
  expect((await service.getProvider(first)).models.main).toBe('second')
  await service.deleteProvider(first)
  await expect(save('first', { providerId: first })).rejects.toMatchObject(conflict)
  expect((await service.getProvider(second)).models.main).toBe('second')
})

test.each([true, false])('main free recommends once and requires reselection for a retired main (active=%s)', async active => {
  const service = new ProviderService()
  const signal = new AbortController().signal
  const other = await service.addProvider({ ...draft, activateOnSave: true })
  const first = freeCatalog('first', 'second')
  const id = await service.configureEchoFlowMainFree(first, 'first', signal, 'Main', 'sync')
  await saveFreeLogin()
  expect((await service.getProvider(id)).models.main).toBe('first')
  if (active) await service.activateProvider(id)
  const file = join(getEchoFlowInternalDir(sandbox), 'settings.json')
  const before = await fs.readFile(file)
  const next = freeCatalog('second')
  const refresh = () => service.configureEchoFlowMainFree(next, 'second', signal, undefined, 'sync')
  await expect(refresh()).rejects.toMatchObject(retiredFreeModel)
  const after = await fs.readFile(indexPath)
  await expect(refresh()).rejects.toMatchObject(retiredFreeModel)
  const reopened = new ProviderService()
  expect(await reopened.getProvider(id)).toMatchObject({
    name: 'Main', models: { main: 'first' }, credentialSource: { freeModels: ['second'] },
  })
  await expect(reopened.activateProvider(id)).rejects.toMatchObject(retiredFreeModel)
  await expect(reopened.activateProvider(id, signal, 'first')).rejects.toMatchObject(retiredFreeModel)
  await expect(reopened.configureEchoFlowMainFree(next, 'first', signal, undefined, 'select'))
    .rejects.toMatchObject(retiredFreeModel)
  expect((await reopened.listProviders()).activeId).toBe(active ? id : other.id)
  expect(await fs.readFile(indexPath)).toEqual(after)
  expect(await fs.readFile(file)).toEqual(before)
  expect(await reopened.configureEchoFlowMainFree(next, 'second', signal, undefined, 'select')).toBe(id)
  await reopened.activateProvider(id)
  expect(await reopened.getManagedSettings()).toMatchObject({ model: 'second' })
})

test('main free sync preserves the exact managed pick and GET reports a retired pick without selecting a fallback', async () => {
  const service = new ProviderService()
  const signal = new AbortController().signal
  const id = await service.configureEchoFlowMainFree(freeCatalog('main', 'vendor:pick:1m'), 'main', signal, 'Main')
  await saveFreeLogin()
  await service.activateProvider(id, signal, 'vendor:pick:1m')
  const file = join(getEchoFlowInternalDir(sandbox), 'settings.json')
  const before = await fs.readFile(file)
  const next = freeCatalog('vendor:pick', 'main')
  const refresh = () => service.configureEchoFlowMainFree(next, 'vendor:pick', signal, undefined, 'sync')
  await expect(refresh()).rejects.toMatchObject(retiredFreeModel)
  await expect(refresh()).rejects.toMatchObject(retiredFreeModel)
  const after = await fs.readFile(indexPath)
  const read = async (path: string) => {
    const url = new URL(path, 'http://127.0.0.1')
    const result = await handleModelsApi(new Request(url), url, path.split('/').filter(Boolean))
    expect(result.status).toBe(200)
    return result.json()
  }
  expect(await read('/api/models/current')).toMatchObject({ providerId: id, model: { id: 'vendor:pick:1m' } })
  const list = await read('/api/models') as { models: { id: string }[] }
  expect(list.models.map(model => model.id)).toEqual(['main', 'vendor:pick'])
  await expect(service.activateProvider(id)).rejects.toMatchObject(retiredFreeModel)
  await expect(service.setCurrentModel('vendor:pick:1m', id)).rejects.toMatchObject(retiredFreeModel)
  expect(await fs.readFile(indexPath)).toEqual(after)
  expect(await fs.readFile(file)).toEqual(before)
  await service.activateProvider(id, signal, 'vendor:pick')
  expect(await refresh()).toBe(id)
  expect((await service.getProvider(id)).models.main).toBe('main')
  expect((await service.getManagedSettings()).model).toBe('vendor:pick')
  expect(await service.getManagedSettings()).not.toHaveProperty('modelContext')
})

test('main free retires a process and blocks implicit activation when only the saved main was removed', async () => {
  const service = new ProviderService()
  const signal = new AbortController().signal
  const original = freeCatalog('first', 'chosen')
  const id = await service.configureEchoFlowMainFree(original, 'first', signal, undefined, 'select')
  await saveFreeLogin()
  await service.activateProvider(id, signal, 'chosen')
  const capture: { binding?: ProviderProcessBinding } = {}
  const { env } = await service.resolveProcessProvider(id, capture)
  try {
    const reference = new URL(env.ANTHROPIC_BASE_URL!).pathname.split('/').pop()!
    expect(await service.configureEchoFlowMainFree(original, 'chosen', signal, undefined, 'sync')).toBe(id)
    expect(capture.binding?.controller.signal.aborted).toBe(false)
    expect(await service.getProviderForProxy(reference)).toMatchObject({ id })
    const changed = freeCatalog('chosen')
    await expect(service.configureEchoFlowMainFree(changed, 'chosen', signal, undefined, 'sync'))
      .rejects.toMatchObject(retiredFreeModel)
    expect(capture.binding?.controller.signal.aborted).toBe(true)
    expect(await service.getProviderForProxy(reference)).toBeNull()
    expect((await service.getProvider(id)).models.main).toBe('first')
    expect((await service.getManagedSettings()).model).toBe('chosen')
    await expect(service.activateProvider(id)).rejects.toMatchObject(retiredFreeModel)
    expect(await service.activateProvider(id, signal, 'chosen')).toBe('chosen')
  } finally {
    capture.binding?.controller.abort()
  }
})

test('main free sync reads the saved slots in the write lease and leaves other accounts and settings alone', async () => {
  const service = new ProviderService()
  const signal = new AbortController().signal
  const source = freeCatalog('first', 'second')
  const other = await service.configureEchoFlowMainFree({ ...source, accountId: 'another' }, 'first', signal, 'Main')
  const id = await service.configureEchoFlowMainFree(source, 'first', signal, 'Main')
  await saveFreeLogin()
  await service.activateProvider(id)
  const select = service.configureEchoFlowMainFree(source, 'second', signal, undefined, 'select')
  const sync = service.configureEchoFlowMainFree(source, 'first', signal, undefined, 'sync')
  expect(await select).toBe(id)
  expect(await sync).toBe(id)
  const stored = JSON.parse(await fs.readFile(indexPath, 'utf8'))
  const saved = stored.providers.find((entry: { id: string }) => entry.id === id)
  saved.models.haiku = 'first'
  saved.models.fable = 'other'
  saved.models.extra = { retained: true }
  saved.credentialSource.extra = 'keep'
  await fs.writeFile(indexPath, JSON.stringify(stored))
  const file = join(getEchoFlowInternalDir(sandbox), 'settings.json')
  const before = await fs.stat(file)
  const latest = freeCatalog('third', 'second', 'first')
  expect(await service.configureEchoFlowMainFree(latest, 'third', signal, undefined, 'sync')).toBe(id)
  expect(await service.getProvider(id)).toMatchObject({
    models: { ...saved.models, main: 'second' }, credentialSource: { ...latest, extra: 'keep' },
  })
  expect(await service.getProvider(other)).toMatchObject({ models: { main: 'first' }, credentialSource: { accountId: 'another' } })
  expect((await service.getManagedSettings()).model).toBe('second')
  expect((await fs.stat(file)).ino).toBe(before.ino)
})

test('main free reactivation validates a pick that changed while it waited for the settings lease', async () => {
  const service = new ProviderService()
  const id = await service.configureEchoFlowMainFree(freeCatalog('main'), 'main', new AbortController().signal, 'Main')
  await saveFreeLogin()
  await service.activateProvider(id)
  const writer = new ManagedSettingsService()
  const update = writer.updateSettings.bind(writer)
  const trap = spyOn(ManagedSettingsService.prototype, 'updateSettings').mockImplementationOnce(
    async <T>(...args: Parameters<typeof update<T>>): Promise<T> => {
      await update(settings => ({ settings: { ...settings, model: 'retired' }, result: undefined }))
      return update<T>(...args)
    },
  )
  try {
    await expect(service.activateProvider(id)).rejects.toMatchObject(retiredFreeModel)
  } finally {
    trap.mockRestore()
  }
  expect((await service.getManagedSettings()).model).toBe('retired')
})

test('main free auth checks the exact account and call token behind the saved catalog', async () => {
  const service = new ProviderService()
  const id = await service.configureEchoFlowMainFree({
    kind: 'echoflow-main-free', accountId: 'fixture-account', tokenId: 'fixture-token',
    tokenName: 'Fixture', freeModels: ['free'],
  }, 'free', new AbortController().signal, 'Main')
  const credential = spyOn(echoFlowMainFreeService, 'hasLocalCredential')
    .mockResolvedValueOnce(false).mockResolvedValue(true)
  try {
    expect(await service.checkAuthStatus(id)).toEqual({ hasAuth: false, source: 'none', activeProvider: 'Main' })
    expect(await service.checkAuthStatus(id)).toEqual({ hasAuth: true, source: 'echoflow-main-free', activeProvider: 'Main' })
    const index = JSON.parse(await fs.readFile(indexPath, 'utf8'))
    delete index.providers[0].credentialSource.tokenId
    await fs.writeFile(indexPath, JSON.stringify(index))
    expect(await service.checkAuthStatus(id)).toEqual({ hasAuth: false, source: 'none', activeProvider: 'Main' })
    expect(credential.mock.calls).toEqual([['fixture-account', 'fixture-token'], ['fixture-account', 'fixture-token']])
  } finally {
    credential.mockRestore()
  }
})

test('SiHub validates exact model IDs on activation and on a queued managed selection', async () => {
  const service = new ProviderService()
  const signal = new AbortController().signal
  const other = await service.addProvider({ ...draft, activateOnSave: true })
  await service.configureEchoFlowSiHub(siHubCatalog('main', 'vendor:pick:1m'), 'main', signal)
  const saved = (await service.listProviders()).providers.find(entry => entry.id !== other.id)!
  const index = await fs.readFile(indexPath)
  const settings = await service.getManagedSettings()
  await expect(service.activateProvider(saved.id, signal, 'Main')).rejects.toMatchObject({ statusCode: 400, code: 'BAD_REQUEST' })
  expect(await fs.readFile(indexPath)).toEqual(index)
  expect(await service.getManagedSettings()).toEqual(settings)
  await service.activateProvider(saved.id, signal, 'vendor:pick:1m')
  expect(await service.getManagedSettings()).toMatchObject({ model: 'vendor:pick', modelContext: '1m' })
  await expect(service.setCurrentModel('vendor:pick', saved.id)).rejects.toMatchObject({ statusCode: 400 })
  await expect(service.setCurrentModel('unlisted', other.id)).rejects.toMatchObject({ statusCode: 409 })

  const change = service.configureEchoFlowSiHub(siHubCatalog('main'), 'main', signal, 'select')
  const selection = service.setCurrentModel('vendor:pick:1m', saved.id)
  await change
  await expect(selection).rejects.toMatchObject({ statusCode: 400 })
  expect(await service.getManagedSettings()).toMatchObject({ model: 'main' })
  await service.activateProvider(other.id, signal, 'custom:freeform')
  expect(await service.getManagedSettings()).toMatchObject({ model: 'custom:freeform' })
})

test.each(['delete', 'rebind', 'select'])('SiHub sync resolves the saved binding and main inside the write lease after %s', async change => {
  const service = new ProviderService()
  const signal = new AbortController().signal
  const source = siHubCatalog('main', 'new')
  await service.configureEchoFlowSiHub(source, 'main', signal)
  const { id } = (await service.listProviders()).providers[0]!
  if (change === 'delete') await service.deleteProvider(id)
  if (change === 'rebind') await service.configureEchoFlowSiHub({ ...source, bindingId: 'new' }, 'main', signal)
  if (change === 'select') await service.configureEchoFlowSiHub(source, 'new', signal, 'select')
  const before = await fs.readFile(indexPath)
  const sync = service.configureEchoFlowSiHub(siHubCatalog('main', 'new', 'later'), 'main', signal, 'sync')
  if (change === 'select') {
    await sync
    expect(await service.getProvider(id)).toMatchObject({
      models: { main: 'new' }, credentialSource: siHubCatalog('main', 'new', 'later'),
    })
  } else {
    await expect(sync).rejects.toMatchObject({ code: 'model_unavailable' })
    expect(await fs.readFile(indexPath)).toEqual(before)
  }
})

test.each(['sync', 'select'] as const)('a queued SiHub %s cannot publish over a new grant on the same provider', async change => {
  const service = new ProviderService()
  const signal = new AbortController().signal
  const original = { ...siHubCatalog('main', 'chosen'), grantId: crypto.randomUUID() }
  await service.configureEchoFlowSiHub(original, 'main', signal)
  const { id } = (await service.listProviders()).providers[0]!
  const replacement = { ...original, grantId: crypto.randomUUID() }
  const login = service.configureEchoFlowSiHub(replacement, { initialModel: 'main' }, signal)
  const stale = service.configureEchoFlowSiHub(original, 'chosen', signal, change, id)
  await login
  await expect(stale).rejects.toMatchObject({ code: 'grant_changed' })
  const bytes = await fs.readFile(indexPath)
  await expect(service.configureEchoFlowSiHub(siHubCatalog('main', 'chosen'), 'chosen', signal, change, id))
    .rejects.toMatchObject({ code: 'grant_changed' })
  expect((await fs.readFile(indexPath)).equals(bytes)).toBe(true)
  const saved = await service.getProvider(id)
  expect(saved.models.main).toBe('main')
  expect(saved.credentialSource?.kind === replacement.kind && saved.credentialSource.grantId === replacement.grantId).toBe(true)
  const rebound = { ...replacement, bindingId: 'replacement', grantId: crypto.randomUUID() }
  await service.configureEchoFlowSiHub(rebound, { initialModel: 'main' }, signal)
  const before = await fs.readFile(indexPath)
  await expect(service.configureEchoFlowSiHub(replacement, 'chosen', signal, change, id))
    .rejects.toMatchObject({ code: 'grant_changed' })
  expect((await fs.readFile(indexPath)).equals(before)).toBe(true)
})

test('a bound SiHub selection cannot recreate a provider deleted while it waited for the write lease', async () => {
  const service = new ProviderService()
  const signal = new AbortController().signal
  const source = { ...siHubCatalog('main', 'chosen'), grantId: crypto.randomUUID() }
  await service.configureEchoFlowSiHub(source, 'main', signal)
  const { id } = (await service.listProviders()).providers[0]!
  const deleted = service.deleteProvider(id)
  const stale = service.configureEchoFlowSiHub(source, 'chosen', signal, 'select', id)
  await deleted
  await expect(stale).rejects.toMatchObject({ code: 'model_unavailable' })
  expect((await service.listProviders()).providers).toHaveLength(0)
})

test.each(['changed', 'unchanged'])('SiHub sync requires a new selection for a removed model (catalog %s)', async state => {
  const service = new ProviderService()
  const signal = new AbortController().signal
  const refreshed = siHubCatalog('chosen', 'main')
  const initial = state === 'changed' ? siHubCatalog('main', 'chosen:1m') : refreshed
  await service.configureEchoFlowSiHub(initial, 'main', signal)
  const { id } = (await service.listProviders()).providers[0]!
  await service.activateProvider(id)
  const model = state === 'changed' ? 'chosen' : 'removed'
  await service.updateManagedSettings({ model, modelContext: '1m', extra: { keep: true } }, { OTHER: 'keep' })
  const previous = await fs.readFile(indexPath, 'utf8')
  await expect(service.configureEchoFlowSiHub(refreshed, 'main', signal, 'sync'))
    .rejects.toMatchObject({ code: 'model_unavailable' })
  expect(await fs.readFile(indexPath, 'utf8')).toBe(previous)
  expect(await service.getManagedSettings()).toMatchObject({ model, modelContext: '1m' })
  await service.configureEchoFlowSiHub(refreshed, 'main', signal, 'select')
  const settings = await new ProviderService().getManagedSettings()
  expect(settings).toMatchObject({ model: 'main', env: { ANTHROPIC_MODEL: 'main', OTHER: 'keep' }, extra: { keep: true } })
  expect(settings).not.toHaveProperty('modelContext')
  const before = await fs.stat(indexPath)
  await service.configureEchoFlowSiHub(refreshed, 'main', signal, 'sync')
  expect((await fs.stat(indexPath)).ino).toBe(before.ino)
})

test('a caller-supplied fallback cannot replace a retired inactive SiHub default during sync', async () => {
  const service = new ProviderService()
  const signal = new AbortController().signal
  await service.configureEchoFlowSiHub(siHubCatalog('chosen'), 'chosen', signal)
  const index = await fs.readFile(indexPath)
  await expect(service.configureEchoFlowSiHub(siHubCatalog('paid'), 'paid', signal, 'sync'))
    .rejects.toMatchObject({ code: 'model_unavailable' })
  expect(await fs.readFile(indexPath)).toEqual(index)
})

test.each(['authorize', 'sync', 'select'] as const)('SiHub %s distinguishes refreshing a catalog from picking its main', async change => {
  const service = new ProviderService()
  const signal = new AbortController().signal
  const main = change === 'select' ? 'new' : 'old'
  const source = siHubCatalog(main, 'chosen:1m')
  await service.configureEchoFlowSiHub(source, main, signal)
  await saveSiHubLogin(source)
  const { id } = (await service.listProviders()).providers[0]!
  await service.activateProvider(id, undefined, 'chosen:1m')
  const refreshed = siHubCatalog('new', 'chosen:1m')
  await service.configureEchoFlowSiHub(refreshed, 'new', signal, change)
  const settings = await service.getManagedSettings()
  expect(settings).toMatchObject({ env: { ANTHROPIC_MODEL: 'new' } })
  if (change !== 'select') {
    expect(await getRuntimeSettings()).toMatchObject({ providerId: id, model: 'chosen:1m' })
  } else {
    expect(settings.model).toBe('new')
    expect(settings).not.toHaveProperty('modelContext')
  }
})

test('SiHub only reconciles the active account and leaves a namesake custom provider alone', async () => {
  const service = new ProviderService()
  const signal = new AbortController().signal
  const source = siHubCatalog('main', 'chosen')
  await service.configureEchoFlowSiHub(source, 'main', signal)
  const saved = (await service.listProviders()).providers[0]!
  await service.activateProvider(saved.id, undefined, 'chosen')
  const before = await service.getManagedSettings()
  await service.configureEchoFlowSiHub({ ...siHubCatalog('other'), subject: 'other' }, 'other', signal)
  expect(await service.getManagedSettings()).toEqual(before)
  const ordinary = await service.addProvider({ ...draft, name: saved.name, activateOnSave: true })
  const custom = await service.getManagedSettings()
  await service.configureEchoFlowSiHub(siHubCatalog('main'), 'main', signal, 'sync')
  expect((await service.listProviders()).activeId).toBe(ordinary.id)
  expect(await service.getManagedSettings()).toEqual(custom)
  expect((await service.getProvider(ordinary.id)).apiKey).toBe(draft.apiKey)
})

test('a remote batch reserves trimmed names inside the index lease and skips a fully duplicated write', async () => {
  const service = new ProviderService()
  const local = await service.addProvider(draft)
  const incoming = { ...draft, name: ' New ', apiKey: 'remote-fixture' }
  const batch = [{ ...incoming, name: ' Existing ' }, incoming, { ...incoming, name: 'New' }]
  const options = { skipExistingNames: true }
  const imported = await service.importProviders(batch, undefined, options)
  expect(imported.map(provider => provider.name)).toEqual([' New '])
  expect((await service.getProvider(local.id)).apiKey).toBe(draft.apiKey)
  const before = await fs.stat(indexPath)
  expect(await service.importProviders(batch, undefined, options)).toEqual([])
  expect((await fs.stat(indexPath)).ino).toBe(before.ino)
  expect(await service.importProviders([incoming, incoming])).toHaveLength(2)
  const saved = await new ProviderService().listProviders()
  expect(saved.activeId).toBeNull()
  expect(saved.providers.map(provider => provider.name)).toEqual(['Existing', ' New ', ' New ', ' New '])
})

test('a queued import checks the destination again before using an updated index', async () => {
  const service = new ProviderService()
  let current = true
  const local = service.addProvider(draft)
  const imported = service.importProviders([{ ...draft, name: 'Remote' }], undefined, {
    skipExistingNames: true, isCurrent: () => current,
  })
  current = false
  await local
  await expect(imported).rejects.toMatchObject({ statusCode: 409 })
  expect((await service.listProviders()).providers.map(provider => provider.name)).toEqual(['Existing'])
})

test('a combined edit keeps the active route and rejects changes to either opening snapshot', async () => {
  const service = new ProviderService()
  const active = await service.addProvider({ ...draft, activateOnSave: true })
  const appearance = { dark: true, nested: { keep: true, size: 1 }, colors: ['blue'] }
  await service.updateManagedSettings({ appearance }, { EXTRA: 'initial' })
  const inactive = await service.addProvider({ ...draft, name: 'Other', apiKey: 'other-key' }, undefined, [
    { key: 'appearance', previous: appearance, value: { nested: { size: 3 }, colors: ['red'] } },
    { env: true, key: 'EXTRA', previous: 'initial', value: 'new' },
  ])
  expect(await service.getManagedSettings()).toMatchObject({
    appearance: { dark: true, nested: { keep: true, size: 3 }, colors: ['red'] },
    env: { EXTRA: 'new', ANTHROPIC_MODEL: draft.models.main },
  })
  expect((await service.listProviders()).activeId).toBe(active.id)
  const expectedRevision = providerEditRevision(await service.getProvider(inactive.id))
  const before = await fs.readFile(indexPath)
  const managed = await service.getManagedSettings()
  await expect(service.updateProviderWithReceipt(inactive.id, { name: 'Stale', expectedRevision }, undefined, [
    { key: 'appearance', previous: appearance, value: { dark: false } },
  ])).rejects.toMatchObject({ statusCode: 409 })
  await expect(service.updateProviderWithReceipt(inactive.id, { name: 'Stale', expectedRevision: '0'.repeat(64) }, undefined, [
    { key: 'ignored', value: true },
  ])).rejects.toMatchObject({ statusCode: 409 })
  expect(await fs.readFile(indexPath)).toEqual(before)
  expect(await service.getManagedSettings()).toEqual(managed)
  const updated = await service.updateProviderWithReceipt(inactive.id, { expectedRevision, activateOnSave: true }, undefined, [
    { env: true, key: 'EXTRA', previous: 'new', value: 'activated' },
  ])
  expect(updated.committedModelId).toBe(draft.models.main)
  expect((await service.getManagedSettings()).env).toMatchObject({ EXTRA: 'activated' })
  expect((await service.listProviders()).activeId).toBe(inactive.id)
})

test.each([
  { key: 'model', value: 'forced' }, { key: 'schemaVersion', value: 2 },
  { env: true, key: 'anthropic_api_key', value: 'replaced' }, { env: true, key: 'EXTRA', value: 42 },
])('a combined edit refuses protected or invalid fields before publishing %j', async change => {
  const service = new ProviderService()
  await expect(service.addProvider(draft, undefined, [change])).rejects.toMatchObject({ statusCode: 400 })
  expect((await service.listProviders()).providers).toEqual([])
  expect(await service.getManagedSettings()).toEqual({})
})

test('cancelled save and use restores both the selection and the index after settings publication', async () => {
  const service = new ProviderService()
  const active = await service.addProvider(draft)
  await service.activateProvider(active.id)
  const previousIndex = await fs.readFile(indexPath)
  const previousSettings = await service.getManagedSettings()
  const abort = new AbortController()
  const writeFile = fs.writeFile
  const staged = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
    await writeFile(...args)
    if (String(args[0]).startsWith(indexPath + '.tmp.')) abort.abort()
  })
  try {
    await expect(service.addProviderWithReceipt({
      ...draft, name: 'Replacement', models: { ...draft.models, main: 'another:1m' }, activateOnSave: true,
    }, abort.signal, [{ key: 'appearance', value: { color: 'blue' } }])).rejects.toMatchObject({ name: 'AbortError' })
  } finally {
    staged.mockRestore()
  }
  expect(abort.signal.aborted).toBe(true)
  expect(await fs.readFile(indexPath)).toEqual(previousIndex)
  expect(await new ProviderService().getManagedSettings()).toEqual(previousSettings)
})
