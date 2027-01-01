import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handleModelsApi } from '../api/models.js'
import { conversationService } from './conversationService.js'
import { resolveCollaborationRuntime } from './sessionCollaborationHost.js'
import { listSessionModels, validateSessionRuntime } from './sessionModelCatalog.js'
import { ProviderService } from './providerService.js'
import { echoFlowMainFreeService } from './echoFlowMainFreeService.js'
import { echoFlowSiHubOAuthService } from './echoFlowSiHubOAuthService.js'
import { hahaOAuthService } from './hahaOAuthService.js'
import { hahaOpenAIOAuthService } from './hahaOpenAIOAuthService.js'
import { hahaGrokOAuthService } from './hahaGrokOAuthService.js'
import { hahaDeepSeekOAuthService } from './hahaDeepSeekOAuthService.js'
import { sessionService } from './sessionService.js'
import { emitSessionTurnEvent } from './sessionTurnEvents.js'
import { executeScheduledSessionTask } from './scheduledTaskHost.js'
import * as handler from '../ws/handler.js'
import type { ScheduledSessionTaskInput } from './scheduledTaskExecution.js'
import type { SavedProvider } from '../types/provider.js'

let directory: string
const provider = (id: string): SavedProvider => ({
  id, name: id, presetId: 'custom', apiFormat: 'anthropic', apiKey: 'fixture-key', baseUrl: 'http://127.0.0.1:1',
  runtimeKind: 'anthropic_compatible',
  models: { main: 'fixture-model', opus: 'fixture-model', sonnet: 'fixture-model', haiku: 'fixture-model' },
})
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'scheduled-default-provider-'))
  spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Live provider access is forbidden'))
  spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({ providers: [provider('active'), provider('other')], activeId: 'active', providerOrder: [] })
  spyOn(ProviderService.prototype, 'getOfficialProviderModels').mockResolvedValue({ main: 'official-fixture', opus: 'official-fixture', sonnet: 'official-fixture', haiku: 'official-fixture' })
  for (const service of [hahaOAuthService, hahaOpenAIOAuthService, hahaGrokOAuthService, hahaDeepSeekOAuthService]) spyOn(service, 'loadTokens').mockResolvedValue(null)
  spyOn(echoFlowSiHubOAuthService, 'requestBinding').mockResolvedValue(siHub.credentialSource)
  spyOn(echoFlowSiHubOAuthService, 'selectionModels').mockImplementation(source => source.models)
  spyOn(sessionService, 'createSession').mockResolvedValue({ sessionId: 'created', workDir: directory } as any)
  spyOn(sessionService, 'appendSessionMetadata').mockResolvedValue(undefined)
  spyOn(handler, 'getSessionTurnState').mockReturnValue('idle')
  spyOn(handler, 'submitScheduledTaskTurn').mockImplementation(async () => {
    emitSessionTurnEvent({ type: 'output', sessionId: 'created', message: { type: 'system', subtype: 'session_message_receipt', message_id: 'occurrence', status: 'consumed' } })
    emitSessionTurnEvent({ type: 'output', sessionId: 'created', message: { type: 'result', is_error: false, result: 'Finished' } })
    return { status: 'queued' }
  })
})
afterEach(async () => {
  mock.restore()
  await rm(directory, { recursive: true, force: true })
})
function input(): ScheduledSessionTaskInput {
  return {
    task: { id: 'task', name: 'Default provider', prompt: 'Reply with Ready', cron: '* * * * *', createdAt: 1, execution: { kind: 'new-session' }, folderPath: directory, permissionMode: 'default' },
    runId: 'run', occurrenceId: 'occurrence', scheduledFor: '2026-10-26T00:00:00Z', signal: new AbortController().signal, canSend: async () => true,
  }
}
const endpoint = { serverHost: '127.0.0.1', serverPort: 1 }

const siHub = {
  ...provider('dedicated'), presetId: 'echoflowsihub', apiKey: '',
  credentialSource: {
    kind: 'echoflowsihub-app-oauth', subject: 'private-user', bindingId: 'private-binding',
    models: [
      { id: 'glm-5.3', protocol: 'openai_responses' },
      { id: 'fixture-model', protocol: 'anthropic_messages' },
    ],
  },
} satisfies SavedProvider

test('collaboration inherits the exact SiHub chat model outside the mapped slots', async () => {
  spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({ providers: [siHub], activeId: siHub.id, providerOrder: [] })
  const url = new URL('http://localhost/api/models')
  const response = await handleModelsApi(new Request(url), url, ['api', 'models'])
  expect(await response.json()).toMatchObject({ models: [{ id: 'fixture-model' }, { id: 'glm-5.3' }] })
  const runtime = { providerId: siHub.id, modelId: 'glm-5.3', effortLevel: 'high' }
  spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue(runtime)
  try {
    expect(await resolveCollaborationRuntime('parent', {})).toEqual(runtime)
    expect(await resolveCollaborationRuntime('parent', { runtime })).toEqual(runtime)
    await expect(resolveCollaborationRuntime('parent', { providerId: siHub.id, model: 'GLM-5.3' }))
      .rejects.toMatchObject({ code: 'SESSION_MODEL_UNAVAILABLE' })
    const catalog = await listSessionModels()
    expect(catalog.map(model => model.modelId)).toEqual(['fixture-model', 'glm-5.3'])
    expect(catalog[0]).toMatchObject({ isDefault: true, aliases: expect.arrayContaining(['main', 'default', 'opus']) })
    expect(catalog[1]).toMatchObject({ isProviderDefault: false, isDefault: false })
    expect(catalog[1]?.defaultEffort).toBeUndefined()
    expect(JSON.stringify(catalog)).not.toContain('private-')
    expect(globalThis.fetch).not.toHaveBeenCalled()
  } finally {
    handler.__resetWebSocketHandlerStateForTests()
  }
})

test('a newly verified catalog retires a dedicated model without moving the delegated selection', async () => {
  spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({
    providers: [siHub], activeId: siHub.id, providerOrder: [],
  })
  const checked = spyOn(echoFlowSiHubOAuthService, 'selectionModels').mockReturnValue(siHub.credentialSource.models)
  const selected = await resolveCollaborationRuntime('parent', { providerId: siHub.id, model: 'glm-5.3' })
  checked.mockReturnValue([{ id: 'fixture-model', protocol: 'anthropic_messages' }])
  const catalog = await listSessionModels()
  expect(catalog.map(model => model.modelId)).toEqual(['fixture-model'])
  await expect(validateSessionRuntime(selected)).rejects.toMatchObject({ code: 'SESSION_MODEL_UNAVAILABLE' })
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

test('collaboration rejects a changed grant between resolving and validating a delegated selection', async () => {
  const index = spyOn(ProviderService.prototype, 'listProviders')
  const catalog = (grantId: string) => ({
    providers: [{ ...siHub, credentialSource: { ...siHub.credentialSource, grantId } }], activeId: siHub.id, providerOrder: [],
  })
  spyOn(echoFlowSiHubOAuthService, 'requestBinding').mockResolvedValue({ ...siHub.credentialSource, grantId: 'first' })
  index.mockResolvedValue(catalog('first'))
  const selected = await resolveCollaborationRuntime('parent', { providerId: siHub.id, model: 'glm-5.3' })
  expect(Object.keys(selected).sort()).toEqual(['modelId', 'providerId'])
  index.mockResolvedValue(catalog('second'))
  await expect(validateSessionRuntime(selected)).rejects.toMatchObject({ code: 'SESSION_MODEL_UNAVAILABLE' })
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

test.each(['main', 'dedicated'])('withholds a saved %s route after a login change without a provider edit', async kind => {
  const active = provider('ordinary')
  const saved: SavedProvider = kind === 'dedicated' ? siHub : {
    ...provider('free'), presetId: 'echoflowai', apiKey: '', apiFormat: 'openai_chat',
    credentialSource: {
      kind: 'echoflow-main-free', accountId: 'first', tokenId: '7', tokenName: 'Key', freeModels: ['fixture-model'],
    },
  }
  spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({
    providers: [active, saved], activeId: active.id, providerOrder: [],
  })
  const device = spyOn(echoFlowMainFreeService, 'canResolveInference').mockResolvedValue(true)
  const selection = await resolveCollaborationRuntime('parent', { providerId: saved.id, model: 'fixture-model' })
  if (kind === 'dedicated') {
    spyOn(echoFlowSiHubOAuthService, 'requestBinding').mockResolvedValue({ subject: 'other', bindingId: 'other' })
  } else {
    device.mockResolvedValue(false)
  }
  await expect(validateSessionRuntime(selection)).rejects.toMatchObject({ code: 'SESSION_MODEL_UNAVAILABLE' })
  expect((await listSessionModels()).some(entry => entry.providerId === saved.id)).toBe(false)
  const request = input()
  request.task.providerId = saved.id
  request.task.model = 'fixture-model'
  expect(await executeScheduledSessionTask(request, endpoint)).toMatchObject({ status: 'failed' })
  expect(handler.submitScheduledTaskTurn).not.toHaveBeenCalled()
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

test('scheduled SiHub selection keeps the bound provider when the active provider offers the same model', async () => {
  const active = provider('active')
  active.models.main = 'glm-5.3'
  spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({ providers: [active, siHub], activeId: active.id, providerOrder: [] })
  const request = input()
  request.task.providerId = siHub.id
  request.task.model = 'glm-5.3'
  expect(await executeScheduledSessionTask(request, endpoint)).toMatchObject({ status: 'completed' })
  expect(sessionService.appendSessionMetadata).toHaveBeenCalledWith('created', expect.objectContaining({
    runtimeProviderId: siHub.id, runtimeModelId: 'glm-5.3', permissionMode: 'default',
    runtimePreserveProvider: true, runtimeAccountRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
  }))
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

test.each(['fixture-model', 'opus', undefined])('a removed SiHub default cannot start a scheduled session via %s', async model => {
  const removed = {
    ...siHub,
    credentialSource: { ...siHub.credentialSource, models: siHub.credentialSource.models.filter(model => model.id !== 'fixture-model') },
  }
  spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({ providers: [provider('active'), removed], activeId: 'active', providerOrder: [] })
  const request = input()
  request.task.providerId = removed.id
  request.task.model = model
  expect(await executeScheduledSessionTask(request, endpoint)).toMatchObject({ status: 'failed', error: expect.stringContaining('unavailable') })
  expect(sessionService.createSession).not.toHaveBeenCalled()
  expect(handler.submitScheduledTaskTurn).not.toHaveBeenCalled()
})

// Use the actual model catalog and resolver: mocking resolveSessionRuntime hid
// the original null/default fallback in the task-page creation path.
test.each([false, true])('task-page omitted runtime uses the active provider (official account present: %s)', async officialAvailable => {
  if (officialAvailable) spyOn(hahaOAuthService, 'loadTokens').mockResolvedValue({ accessToken: 'fixture-token' } as any)
  expect(await executeScheduledSessionTask(input(), endpoint)).toMatchObject({ status: 'completed' })
  expect(sessionService.appendSessionMetadata).toHaveBeenCalledWith('created', expect.objectContaining({ runtimeProviderId: 'active', runtimeModelId: 'fixture-model' }))
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

test.each([null, 'other'])('an explicitly selected provider %s overrides the global default', async selected => {
  spyOn(hahaOAuthService, 'loadTokens').mockResolvedValue({ accessToken: 'fixture-token' } as any)
  const request = input()
  request.task.providerId = selected
  expect(await executeScheduledSessionTask(request, endpoint)).toMatchObject({ status: 'completed' })
  expect(sessionService.appendSessionMetadata).toHaveBeenCalledWith('created', expect.objectContaining({ runtimeProviderId: selected, runtimeModelId: selected === null ? 'official-fixture' : 'fixture-model' }))
})

test('a model without a provider resolves within the active provider, even if another has the same model', async () => {
  const request = input()
  request.task.model = 'fixture-model'
  expect(await executeScheduledSessionTask(request, endpoint)).toMatchObject({ status: 'completed' })
  expect(sessionService.appendSessionMetadata).toHaveBeenCalledWith('created', expect.objectContaining({ runtimeProviderId: 'active', runtimeModelId: 'fixture-model' }))
})

test('an unavailable explicit provider fails without silently switching to the active provider', async () => {
  const request = input()
  request.task.providerId = 'deleted-provider'
  expect(await executeScheduledSessionTask(request, endpoint)).toMatchObject({ status: 'failed', error: expect.stringContaining('unavailable') })
  expect(sessionService.createSession).not.toHaveBeenCalled()
})

test('omitted runtime with native desktop defaults does not become an explicit OAuth selection', async () => {
  spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({ providers: [], activeId: null, providerOrder: [] })
  expect(await executeScheduledSessionTask(input(), endpoint)).toMatchObject({ status: 'completed' })
  const metadata = (sessionService.appendSessionMetadata as ReturnType<typeof spyOn>).mock.calls[0]?.[1]
  expect(metadata).not.toHaveProperty('runtimeProviderId')
  expect(metadata).not.toHaveProperty('runtimeModelId')
  expect(globalThis.fetch).not.toHaveBeenCalled()
})
