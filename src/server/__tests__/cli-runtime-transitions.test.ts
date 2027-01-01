import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import axios from 'axios'
import { createHash, createHmac } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { resolveEchoFlowSiHubFormat } from '../../shared/modelApiFormats.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { createRuntimeHost } from '../runtime/controlPlane.js'
import { migrationMaintenance } from '../migrationMaintenance.js'
import { conversationService } from '../services/conversationService.js'
import { getEchoFlowInternalDir } from '../services/echoFlowConfigRoot.js'
import { echoFlowMainFreeService } from '../services/echoFlowMainFreeService.js'
import { echoFlowAccountService } from '../services/echoflowApiService.js'
import { ECHOFLOWSIHUB_OAUTH, EchoFlowSiHubOAuthService, echoFlowSiHubOAuthService } from '../services/echoFlowSiHubOAuthService.js'
import { hahaOAuthService } from '../services/hahaOAuthService.js'
import { hahaOpenAIOAuthService } from '../services/hahaOpenAIOAuthService.js'
import { hahaDeepSeekOAuthService } from '../services/hahaDeepSeekOAuthService.js'
import { hahaGrokOAuthService } from '../services/hahaGrokOAuthService.js'
import { providerEditRevision, ProviderService } from '../services/providerService.js'
import { hasCurrentProviderAccount, runtimeProviderBinding, sessionRuntimeMetadata } from '../services/sessionModelCatalog.js'
import { SessionService, sessionService, type SessionLaunchInfo } from '../services/sessionService.js'
import { SettingsService } from '../services/settingsService.js'
import type { ProviderCredentialSource } from '../types/provider.js'
import {
  __enqueueRuntimeTransitionForTests,
  __markActiveTurnForTests,
  __resetWebSocketHandlerStateForTests,
  __settleActiveTurnForTests,
  applyCollaborationRuntime,
  getCollaborationRuntime,
  getRuntimeSettings,
  getSessionTurnState,
  handleWebSocket,
  type SessionConnection,
} from '../ws/handler.js'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

async function flushMicrotasks() {
  for (let index = 0; index < 30; index++) await Promise.resolve()
}

const providers = ['provider-a', 'provider-b'].map((id, index) => ({
  id,
  presetId: 'deepseek',
  name: id,
  apiKey: 'fixture-key',
  baseUrl: 'http://127.0.0.1:1/anthropic',
  apiFormat: 'anthropic' as const,
  runtimeKind: 'anthropic_compatible' as const,
  models: {
    main: index === 0 ? 'deepseek-v4-pro' : 'deepseek-v4-flash',
    haiku: 'deepseek-v4-flash',
    sonnet: 'deepseek-v4-pro',
    opus: 'deepseek-v4-pro',
  },
}))

// shortcut: the trusted executable fixture uses POSIX X_OK, add a native .exe fixture for Windows coverage.
describe.skipIf(process.platform === 'win32')('WebSocket CLI runtime transitions', () => {
  let root: string
  let previousEnv: NodeJS.ProcessEnv
  let sessionId: string
  let launchInfo: SessionLaunchInfo
  let running: boolean
  let sent: Record<string, any>[]
  let ws: SessionConnection
  let outputCallbacks: Set<(message: any) => void>
  let lifecycle: string[]

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ws-cli-runtime-')))
    previousEnv = { ...process.env }
    const installedPath = join(root, 'installed-claude')
    const configPath = join(root, 'claude-code-runtime.json')
    await writeFile(installedPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    await writeFile(configPath, JSON.stringify({ schemaVersion: 1, defaultRuntimeId: 'bundled', installedPath }))
    const env = createSandboxedTestEnvironment(root, {
      CLAUDE_APP_ROOT: root,
      ECHOFLOW_CLAUDE_CODE_RUNTIME_CONFIG: configPath,
    })
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, env)
    resetSettingsCache()
    __resetWebSocketHandlerStateForTests()

    sessionId = crypto.randomUUID()
    launchInfo = {
      filePath: join(root, `${sessionId}.jsonl`), projectDir: root, workDir: root,
      transcriptMessageCount: 1, customTitle: 'Fixture conversation', permissionMode: 'default',
    }
    running = true
    sent = []
    lifecycle = []
    outputCallbacks = new Set()
    ws = {
      data: { sessionId, connectedAt: Date.now(), channel: 'client', sdkToken: null, serverPort: 0, serverHost: '127.0.0.1', localRuntimeControl: true },
      send: mock(payload => { sent.push(JSON.parse(String(payload))); return 1 }),
      close: mock(() => {}),
    }
    spyOn(sessionService, 'getSessionLaunchInfo').mockImplementation(async () => launchInfo)
    spyOn(sessionService, 'getSessionWorkDir').mockResolvedValue(root)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Fixture conversation')
    spyOn(sessionService, 'shouldPersistSession').mockReturnValue(false)
    spyOn(sessionService, 'appendSessionMetadata').mockImplementation(async (_id, metadata) => { Object.assign(launchInfo, metadata) })
    spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue({})
    spyOn(SettingsService.prototype, 'getPermissionMode').mockResolvedValue('default')
    spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({ providers, activeId: 'provider-a', providerOrder: providers.map(provider => provider.id) })
    spyOn(ProviderService.prototype, 'getManagedSettings').mockResolvedValue({ model: 'deepseek-v4-pro' })
    spyOn(ProviderService.prototype, 'getProvider').mockImplementation(async id => {
      const provider = providers.find(entry => entry.id === id)
      if (!provider) throw new Error(`Unknown fixture provider: ${id}`)
      return provider
    })
    spyOn(conversationService, 'hasSession').mockImplementation(() => running)
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue(root)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'onOutput').mockImplementation((_id, callback) => { outputCallbacks.add(callback) })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_id, callback) => { outputCallbacks.delete(callback) })
    spyOn(conversationService, 'clearOutputCallbacks').mockImplementation(() => { outputCallbacks.clear() })
    spyOn(conversationService, 'startSession').mockImplementation(async () => { lifecycle.push('start'); running = true })
    spyOn(conversationService, 'stopSession').mockImplementation(() => { lifecycle.push('stop'); running = false; outputCallbacks.clear() })
    spyOn(conversationService, 'sendInterrupt').mockImplementation(() => { lifecycle.push('interrupt'); return true })
  })

  afterEach(async () => {
    __resetWebSocketHandlerStateForTests()
    await ws.data.runtimeHost?.close()
    mock.restore()
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, previousEnv)
    resetSettingsCache()
    await rm(root, { recursive: true, force: true })
  })

  function emit(message: Record<string, unknown>) {
    for (const callback of [...outputCallbacks]) callback(message)
  }

  async function drainTransitions() {
    await __enqueueRuntimeTransitionForTests(sessionId, Promise.resolve())
  }

  async function openAndWaitForRuntime() {
    const ready = deferred()
    ws.send = raw => {
      const frame = JSON.parse(String(raw))
      sent.push(frame)
      if (frame.type === 'runtime_config_applied' || frame.type === 'error') ready.resolve()
      return 1
    }
    handleWebSocket.open(ws)
    await ready.promise
  }

  async function signInMainFixture(userId: string, expiresAt = Date.now() + 3_600_000) {
    const directory = getEchoFlowInternalDir(join(root, '.claude'))
    await mkdir(directory, { recursive: true })
    const main = {
      userId, managementToken: 'fixture-management',
      tokens: [{ id: '9', name: 'fixture', key: 'sk-fixture-' + userId }],
    }
    await writeFile(join(directory, 'echoflow-account.json'), JSON.stringify({
      schemaVersion: 3, accounts: { main, dedicated: null },
    }))
    await writeFile(join(directory, 'echoflow-main-free.json'), JSON.stringify({
      schemaVersion: 1, deviceId: 'fixture-device',
      attest: { userId, key: 'dsk-fixture', expiresAt, savedAt: Date.now() - 60_000 },
    }))
  }

  function useAccountProvider(credentialSource: ProviderCredentialSource) {
    const provider = { ...providers[1]!, credentialSource }
    // These transition fixtures replace the provider and its login together.
    // Separate account-switch tests below exercise the actual local stores.
    spyOn(echoFlowMainFreeService, 'canResolveInference').mockImplementation(async (accountId, tokenId) => {
      const current = provider.credentialSource
      return current.kind === 'echoflow-main-free' && current.accountId === accountId && current.tokenId === tokenId
    })
    spyOn(echoFlowSiHubOAuthService, 'requestBinding').mockImplementation(async () => {
      const current = provider.credentialSource
      return current.kind === 'echoflowsihub-app-oauth' ? current : null
    })
    spyOn(echoFlowSiHubOAuthService, 'canRunModel').mockImplementation((source, id) =>
      !!resolveEchoFlowSiHubFormat(source, id))
    const index = { providers: [providers[0]!, provider], activeId: 'provider-a', providerOrder: ['provider-a', provider.id] }
    const list = spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue(index)
    return { provider, list }
  }

  function useOfflineCatalog() {
    for (const service of [hahaOAuthService, hahaOpenAIOAuthService, hahaDeepSeekOAuthService, hahaGrokOAuthService]) {
      spyOn(service, 'loadTokens').mockResolvedValue(null)
    }
  }

  it('keeps failed engine selection visible across windows and reconnect until a valid CLI is applied', async () => {
    running = false
    launchInfo.transcriptMessageCount = 0
    process.env.ECHOFLOW_AGY_EXECUTABLE = join(root, 'missing-agy')
    ws.data.localRuntimeControl = true
    ws.data.runtimeHost = createRuntimeHost()
    const otherFrames: Record<string, unknown>[] = []
    const other: SessionConnection = {
      ...ws, data: { ...ws.data },
      send: mock(payload => { otherFrames.push(JSON.parse(String(payload))); return 1 }),
    }
    handleWebSocket.open(ws)
    handleWebSocket.open(other)
    await flushMicrotasks()
    expect(otherFrames).toContainEqual({ type: 'antigravity_session', state: 'available', repositoryLaunch: true })

    handleWebSocket.message(ws, JSON.stringify({ type: 'open_antigravity' }))
    await drainTransitions()
    const failure = { type: 'antigravity_session', state: 'failed', repositoryLaunch: true }
    expect(sent).toContainEqual(failure)
    expect(otherFrames).toContainEqual(failure)
    handleWebSocket.close(ws, 1000, 'reconnect')
    sent.length = 0
    ws = { ...ws, data: { ...ws.data } }
    handleWebSocket.open(ws)
    await flushMicrotasks()
    expect(sent.filter(frame => frame.type === 'antigravity_session')).toEqual([failure])

    handleWebSocket.message(ws, JSON.stringify({ type: 'set_cli_runtime', cliRuntimeId: 'bundled' }))
    await drainTransitions()
    expect(otherFrames).toContainEqual({ type: 'cli_runtime_applied', cliRuntimeId: 'bundled' })
    sent.length = 0
    handleWebSocket.message(ws, JSON.stringify({ type: 'open_antigravity' }))
    await drainTransitions()
    expect(sent).toEqual([{ type: 'cli_runtime_applied', cliRuntimeId: 'bundled' }])
    handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
    await flushMicrotasks()
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'antigravity_session' }))
    expect(lifecycle).toEqual([])
  })

  it('rejects CLI selection on a different engine before stopping or publishing a replacement', async () => {
    launchInfo.executionBinding = {
      schemaVersion: 1, engineId: 'antigravity', driverId: 'antigravity-acp', installationId: 'system-agy',
      cwd: root, nativeSessionId: 'agy-session',
    }
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_cli_runtime', cliRuntimeId: 'installed' }))
    await drainTransitions()
    expect(lifecycle).toEqual([])
    expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
    expect(sent).toContainEqual(expect.objectContaining({ type: 'error', code: 'SESSION_ENGINE_UNAVAILABLE' }))
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'cli_runtime_applied' }))
  })

  it('replaces a running legacy launcher even when the previous pin is bundled', async () => {
    launchInfo.cliRuntimeId = 'bundled'
    spyOn(conversationService, 'getSessionCliRuntimeId').mockReturnValue(undefined)
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_cli_runtime', cliRuntimeId: 'bundled' }))
    await drainTransitions()
    expect(conversationService.startSession).toHaveBeenCalledWith(
      sessionId, root, expect.any(String), expect.objectContaining({ cliRuntimeId: 'bundled' }),
    )
    expect(sent).toContainEqual({ type: 'cli_runtime_applied', cliRuntimeId: 'bundled' })
  })

  it('replays the saved pin on connect and the running runtime on sync', async () => {
    running = false
    launchInfo.cliRuntimeId = 'installed'
    handleWebSocket.open(ws)
    await flushMicrotasks()
    expect(sent).toContainEqual({ type: 'cli_runtime_applied', cliRuntimeId: 'installed' })

    running = true
    spyOn(conversationService, 'getSessionCliRuntimeId').mockReturnValue('bundled')
    sent.length = 0
    handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
    await flushMicrotasks()
    expect(sent).toContainEqual({ type: 'cli_runtime_applied', cliRuntimeId: 'bundled' })
  })

  it('defers an installed CLI selection during an active turn and uses it after Stop without replaying cancelled input', async () => {
    const firstSend = deferred()
    const nextSend = deferred()
    const stopFallbacks: Array<() => void> = []
    const controlledTimeout = new Proxy(globalThis.setTimeout, {
      apply(schedule, _receiver, args: Parameters<typeof setTimeout>) {
        const timer = schedule(...args)
        const [callback, delay, ...params] = args
        if (delay === 3_000) {
          clearTimeout(timer)
          stopFallbacks.push(() => callback(...params))
        }
        return timer
      },
    })
    spyOn(globalThis, 'setTimeout').mockImplementation(controlledTimeout)
    const sendMessage = spyOn(conversationService, 'sendMessage').mockImplementation(async (_id, content, _attachments, options) => {
      expect(options?.canSend?.()).toBe(true)
      options?.onCommitted?.()
      lifecycle.push(`send:${content}`)
      if (content === 'Cancelled input') firstSend.resolve()
      else nextSend.resolve()
      return true
    })

    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Cancelled input' }))
    await firstSend.promise
    await flushMicrotasks()
    expect(getSessionTurnState(sessionId)).toBe('running')

    handleWebSocket.message(ws, JSON.stringify({ type: 'set_cli_runtime', cliRuntimeId: 'installed' }))
    await drainTransitions()
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'error' }))
    expect(conversationService.stopSession).not.toHaveBeenCalled()
    expect(conversationService.startSession).not.toHaveBeenCalled()
    expect(conversationService.sendInterrupt).not.toHaveBeenCalled()
    expect(getSessionTurnState(sessionId)).toBe('running')

    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    expect(conversationService.sendInterrupt).toHaveBeenCalledWith(sessionId)
    emit({ type: 'result', subtype: 'error', is_error: true, result: 'Interrupted' })
    await drainTransitions()
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Fresh input' }))
    await nextSend.promise
    await flushMicrotasks()

    expect(conversationService.startSession).toHaveBeenLastCalledWith(
      sessionId, root, expect.stringContaining(`/sdk/${sessionId}`),
      expect.objectContaining({ cliRuntimeId: 'installed', providerId: 'provider-a', model: 'deepseek-v4-pro', resumeInterruptedTurn: false }),
    )
    expect(launchInfo.cliRuntimeId).toBe('installed')
    expect(sendMessage.mock.calls.map(call => call[1])).toEqual(['Cancelled input', 'Fresh input'])
    expect(lifecycle).toEqual(['send:Cancelled input', 'interrupt', 'stop', 'start', 'send:Fresh input'])
    const stopCount = lifecycle.filter(event => event === 'stop').length
    for (const fallback of stopFallbacks) fallback()
    expect(conversationService.stopSession).toHaveBeenCalledTimes(stopCount)
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'error' }))
  })

  it('retains the installed CLI pin and later provider/model across overlapping selections', async () => {
    launchInfo.runtimeProviderId = 'provider-a'
    launchInfo.runtimeModelId = 'deepseek-v4-pro'
    launchInfo.cliRuntimeId = 'bundled'
    const barrier = deferred()
    const delivered = deferred()
    const setModel = spyOn(conversationService, 'setModel').mockResolvedValue(true)
    const sendMessage = spyOn(conversationService, 'sendMessage').mockImplementation(async (_id, _content, _attachments, options) => {
      expect(options?.canSend?.()).toBe(true)
      options?.onCommitted?.()
      delivered.resolve()
      return true
    })
    handleWebSocket.open(ws)
    void __enqueueRuntimeTransitionForTests(sessionId, barrier.promise)
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_cli_runtime', cliRuntimeId: 'installed' }))
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_runtime_config', providerId: 'provider-b', modelId: 'deepseek-v4-flash' }))
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Use both selections' }))
    barrier.resolve()
    await drainTransitions()
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'error' }))
    await delivered.promise
    await flushMicrotasks()

    expect(conversationService.startSession).toHaveBeenLastCalledWith(
      sessionId, root, expect.stringContaining(`/sdk/${sessionId}`),
      expect.objectContaining({ cliRuntimeId: 'installed', providerId: 'provider-b', model: 'deepseek-v4-flash' }),
    )
    expect(await getRuntimeSettings(sessionId)).toMatchObject({ cliRuntimeId: 'installed', providerId: 'provider-b', model: 'deepseek-v4-flash' })
    expect(launchInfo).toMatchObject({ cliRuntimeId: 'installed', runtimeProviderId: 'provider-b', runtimeModelId: 'deepseek-v4-flash' })
    expect(setModel).not.toHaveBeenCalled()
    expect(sendMessage).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['default provider', undefined, undefined, 'provider-a', 'deepseek-v4-pro'],
    ['restored override', 'provider-b', 'deepseek-v4-flash', 'provider-b', 'deepseek-v4-flash'],
    ['stale provider fallback', 'deleted-provider', 'obsolete-model', 'provider-a', 'deepseek-v4-pro'],
  ] as const)('restores the CLI pin through the %s settings path', async (_path, providerId, modelId, expectedProvider, expectedModel) => {
    launchInfo.cliRuntimeId = 'installed'
    if (modelId !== undefined) {
      launchInfo.runtimeProviderId = providerId
      launchInfo.runtimeModelId = modelId
    }
    expect(await getRuntimeSettings(sessionId)).toMatchObject({
      cliRuntimeId: 'installed', providerId: expectedProvider, model: expectedModel, permissionMode: 'default',
    })
    expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
    expect(conversationService.startSession).not.toHaveBeenCalled()
  })

  it.each(['deepseek-v4-pro:1m', undefined])('refuses an unmarked deleted provider without a distinct replacement model (%s)', async model => {
    launchInfo.runtimeProviderId = crypto.randomUUID()
    launchInfo.runtimeModelId = model
    await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ statusCode: 409 })
    expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
  })

  it.each([true, false])('recovers a v0.7.7 ordinary selection with only openAIFastMode=false (replay %s)', async replay => {
    running = false
    const providerId = crypto.randomUUID()
    Object.assign(launchInfo, {
      runtimeProviderId: providerId, runtimeModelId: 'retired-model', openAIFastMode: false, effortLevel: 'high',
    })
    spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue({ effort: 'medium' })
    handleWebSocket.open(ws)
    if (replay) {
      const request = { providerId, modelId: 'retired-model', openAIFastMode: false, effortLevel: 'high' }
      const frame = JSON.stringify({ type: 'set_runtime_config', ...request })
      handleWebSocket.message(ws, frame)
      handleWebSocket.message(ws, frame)
      await migrationMaintenance.drain()
      const confirmations = sent.filter(frame => frame.type === 'runtime_config_applied')
      expect(confirmations).toHaveLength(2)
      for (const confirmation of confirmations) {
        expect(confirmation).toMatchObject({
          providerId: 'provider-a', modelId: 'deepseek-v4-pro', effortLevel: 'medium', requestedConfig: request,
        })
      }
    }
    expect(await getRuntimeSettings(sessionId)).toMatchObject({
      providerId: 'provider-a', model: 'deepseek-v4-pro', effort: 'medium',
    })
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'error' }))
  })

  it('keeps legacy ordinary fallback independent of disabled runtime modes', async () => {
    running = false
    Object.assign(launchInfo, {
      runtimeProviderId: 'retired', runtimeModelId: 'retired-model',
      openAIFastMode: false, claudeFastMode: false, ultracode: false,
    })
    expect(await getRuntimeSettings(sessionId)).toMatchObject({ providerId: 'provider-a', model: 'deepseek-v4-pro' })
  })

  it.each(['direct', 'replay', 'numbered'] as const)(
    'refuses an unlike account default for a missing unmarked provider (%s)', async path => {
      running = false
      const original = { providerId: 'removed', modelId: 'retired' }
      Object.assign(launchInfo, { runtimeProviderId: original.providerId, runtimeModelId: original.modelId })
      const { provider, list } = useAccountProvider({
        kind: 'echoflow-main-free', accountId: 'owner', tokenId: '9', tokenName: 'app', freeModels: ['deepseek-v4-flash'],
      })
      list.mockResolvedValue({ providers: [provider], activeId: provider.id, providerOrder: [provider.id] })
      spyOn(ProviderService.prototype, 'getManagedSettings').mockResolvedValue({ model: provider.models.main })
      spyOn(conversationService, 'getSessionRuntimeSelection').mockImplementation(() =>
        running ? { providerId: provider.id, modelId: provider.models.main } : undefined)
      const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
      handleWebSocket.open(ws)
      if (path !== 'direct') {
        handleWebSocket.message(ws, JSON.stringify({
          type: 'set_runtime_config', ...original,
          ...(path === 'numbered' && { preserveProvider: false, runtimeRequestId: 'restore' }),
        }))
      }
      handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'stay private', clientMessageId: 'draft' }))
      await migrationMaintenance.drain()
      expect(conversationService.startSession).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
      expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
      expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
      expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft', retryable: true }))
      await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ statusCode: 409 })
    },
  )

  it.each(['clear', 'disconnect'] as const)('keeps a recognized legacy free owner through %s and a cold direct send', async action => {
    running = false
    const storage = new SessionService()
    spyOn(storage, 'shouldPersistSession').mockReturnValue(true)
    const created = await storage.createSession(root)
    sessionId = created.sessionId
    ws.data.sessionId = sessionId
    const { provider, list } = useAccountProvider({
      kind: 'echoflow-main-free', accountId: 'fixture', tokenId: '9', tokenName: 'fixture', freeModels: ['free-only'],
    })
    const old = {
      workDir: root, runtimeProviderId: provider.id, runtimeModelId: 'free-only', effortLevel: 'high', openAIFastMode: false,
    }
    await storage.appendSessionMetadata(sessionId, old)
    expect((await storage.getSessionLaunchInfo(sessionId))?.runtimePreserveProvider).toBeUndefined()
    spyOn(sessionService, 'getSessionLaunchInfo').mockImplementation(id => storage.getSessionLaunchInfo(id))
    spyOn(sessionService, 'appendSessionMetadata').mockImplementation(storage.appendSessionMetadata.bind(storage))
    spyOn(sessionService, 'clearSessionTranscript').mockImplementation(storage.clearSessionTranscript.bind(storage))
    await openAndWaitForRuntime()
    expect(sent).toContainEqual(expect.objectContaining({ type: 'runtime_config_applied', providerId: provider.id }))
    if (action === 'clear') {
      handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: '/clear' }))
      await migrationMaintenance.drain()
      expect(sent).toContainEqual(expect.objectContaining({ subtype: 'session_cleared' }))
    }
    handleWebSocket.close(ws, 1000, 'disconnect')
    __resetWebSocketHandlerStateForTests()
    const restarted = new SessionService()
    spyOn(sessionService, 'getSessionLaunchInfo').mockImplementation(id => restarted.getSessionLaunchInfo(id))
    const cold = await restarted.getSessionLaunchInfo(sessionId)
    list.mockResolvedValue({ providers: [providers[0]!], activeId: 'provider-a', providerOrder: ['provider-a'] })
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    sent.length = 0
    ws = { ...ws, data: { ...ws.data } }
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'stay private', clientMessageId: 'draft' }))
    await migrationMaintenance.drain()
    expect(conversationService.startSession).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft', retryable: true }))
    expect(cold).toMatchObject({ ...old, runtimePreserveProvider: true, runtimeAccountRevision: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(JSON.stringify(sent)).not.toContain('runtimeAccountRevision')
  })

  it.each([true, false])('shares the legacy account write between reconnecting windows (running %s)', async live => {
    running = live
    const { provider } = useAccountProvider({
      kind: 'echoflow-main-free', accountId: 'first', tokenId: '9', tokenName: 'fixture', freeModels: ['free'],
    })
    const selection = { providerId: provider.id, modelId: 'free' }
    Object.assign(launchInfo, { runtimeProviderId: provider.id, runtimeModelId: selection.modelId })
    if (live) spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue(selection)
    const other: Record<string, unknown>[] = []
    handleWebSocket.open(ws)
    handleWebSocket.open({ ...ws, data: { ...ws.data }, send: raw => other.push(JSON.parse(String(raw))) })
    await flushMicrotasks()
    await migrationMaintenance.drain()
    for (const frames of [sent, other]) {
      expect(frames.filter(frame => frame.type === 'runtime_config_applied')).toMatchObject([selection])
    }
    expect(sessionService.appendSessionMetadata).toHaveBeenCalledTimes(1)
    expect(launchInfo.runtimeAccountRevision).toBe(runtimeProviderBinding(provider)!.runtimeAccountRevision)
  })

  it.each(['account changed', 'marker rejected', 'marker damaged'] as const)(
    'does not publish an obsolete snapshot during the legacy account write (%s)', async state => {
      running = false
      const source = {
        kind: 'echoflow-main-free' as const, accountId: 'first', tokenId: '9', tokenName: 'fixture', freeModels: ['free'],
      }
      const { provider } = useAccountProvider(source)
      Object.assign(launchInfo, { runtimeProviderId: provider.id, runtimeModelId: 'free' })
      spyOn(sessionService, 'appendSessionMetadata').mockImplementation(async (_id, patch) => {
        if (state === 'marker rejected') throw new Error('fixture: cannot save')
        Object.assign(launchInfo, patch)
        if (state === 'marker damaged') launchInfo.runtimeAccountRevision = 'invalid'
        if (state === 'account changed') provider.credentialSource = { ...source, keyRevision: 'changed' }
      })
      handleWebSocket.open(ws)
      await flushMicrotasks()
      await migrationMaintenance.drain()
      expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
      expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
    },
  )

  it('remembers a running legacy account when clear wins the reconnect race', async () => {
    const { provider } = useAccountProvider({
      kind: 'echoflow-main-free', accountId: 'fixture', tokenId: '9', tokenName: 'fixture', freeModels: ['free'],
    })
    Object.assign(launchInfo, { runtimeProviderId: provider.id, runtimeModelId: 'free' })
    spyOn(conversationService, 'getSessionRuntimeSelection').mockImplementation(() =>
      running ? { providerId: provider.id, modelId: 'free' } : undefined)
    const clear = spyOn(sessionService, 'clearSessionTranscript').mockResolvedValue(undefined)
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: '/clear' }))
    await migrationMaintenance.drain()
    expect(clear).toHaveBeenCalledTimes(1)
    expect(sent).toContainEqual(expect.objectContaining({ subtype: 'session_cleared' }))
    expect(launchInfo.runtimeAccountRevision).toBe(runtimeProviderBinding(provider)!.runtimeAccountRevision)
  })

  it('correlates a legacy correction only for the exact unmarked session and an unlike default', async () => {
    running = false
    const selection = { providerId: 'removed', modelId: 'old-model' }
    Object.assign(launchInfo, { runtimeProviderId: selection.providerId, runtimeModelId: selection.modelId, openAIFastMode: false })
    const config = { type: 'set_runtime_config', ...selection, preserveProvider: false, runtimeRequestId: 'restore' }
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify(config))
    await migrationMaintenance.drain()
    expect(sent).toContainEqual(expect.objectContaining({
      type: 'runtime_config_applied', providerId: 'provider-a', modelId: 'deepseek-v4-pro',
      runtimeRequestId: 'restore', requestedConfig: selection,
    }))
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    spyOn(conversationService, 'getSessionRuntimeSelection').mockImplementation(() =>
      running ? { providerId: 'provider-a', modelId: 'deepseek-v4-pro' } : undefined)
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'continue', runtimeRequestId: 'restore' }))
    await migrationMaintenance.drain()
    expect(send.mock.calls.map(call => call[1])).toEqual(['continue'])
  })

  it('can confirm the built-in Claude default for an unmarked ordinary record', async () => {
    running = false
    Object.assign(launchInfo, { runtimeProviderId: 'removed', runtimeModelId: 'old-model' })
    spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({ providers: [], activeId: null, providerOrder: [] })
    spyOn(hahaOAuthService, 'loadTokens').mockResolvedValue(null)
    spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue({ model: 'claude-sonnet-4-6' })
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'set_runtime_config', providerId: 'removed', modelId: 'old-model', preserveProvider: false, runtimeRequestId: 'legacy',
    }))
    await migrationMaintenance.drain()
    expect(sent).toContainEqual(expect.objectContaining({
      type: 'runtime_config_applied', providerId: null, modelId: 'claude-sonnet-4-6', runtimeRequestId: 'legacy',
    }))
    expect(launchInfo.runtimePreserveProvider).toBe(false)
  })

  it('refuses an account taking over the confirmed ordinary replacement before the body', async () => {
    running = false
    Object.assign(launchInfo, { runtimeProviderId: 'removed', runtimeModelId: 'old-model' })
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'set_runtime_config', providerId: 'removed', modelId: 'old-model', preserveProvider: false, runtimeRequestId: 'legacy',
    }))
    await migrationMaintenance.drain()
    const provider = providers[0]!
    expect(sent).toContainEqual(expect.objectContaining({
      type: 'runtime_config_applied', providerId: provider.id, modelId: provider.models.main, runtimeRequestId: 'legacy',
    }))
    spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({
      providers: [{ ...provider, credentialSource: {
        kind: 'echoflow-token', endpoint: 'main', accountId: 'another', tokenId: 'new', tokenName: 'fixture',
      } }], activeId: provider.id, providerOrder: [provider.id],
    })
    spyOn(conversationService, 'getSessionRuntimeSelection').mockImplementation(() =>
      running ? { providerId: provider.id, modelId: provider.models.main } : undefined)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message', content: 'private', clientMessageId: 'draft', runtimeRequestId: 'legacy',
    }))
    await migrationMaintenance.drain()
    expect(conversationService.startSession).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft', retryable: true }))
  })

  it('keeps an ordinary replacement editable by collaboration after a numbered recovery', async () => {
    running = false
    useOfflineCatalog()
    Object.assign(launchInfo, { runtimeProviderId: 'removed', runtimeModelId: 'old-model' })
    spyOn(conversationService, 'stopSessionAndWait').mockResolvedValue()
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'set_runtime_config', providerId: 'removed', modelId: 'old-model', preserveProvider: false, runtimeRequestId: 'legacy',
    }))
    await migrationMaintenance.drain()
    const provider = providers[0]!
    expect(sent).toContainEqual(expect.objectContaining({ type: 'runtime_config_applied', runtimeRequestId: 'legacy' }))
    const choice = { providerId: provider.id, modelId: provider.models.haiku }
    await applyCollaborationRuntime(sessionId, choice)
    expect(await getCollaborationRuntime(sessionId)).toEqual(choice)
    expect(launchInfo.runtimePreserveProvider).toBe(false)
    expect(launchInfo.runtimeAccountRevision).toBeUndefined()
  })

  it.each(['protected', 'unrelated', 'missing metadata', 'reappeared', 'same model'] as const)(
    'refuses a numbered legacy correction for %s without replacing the original record', async state => {
      running = false
      const providerId = state === 'reappeared' ? 'provider-b' : 'missing'
      const modelId = state === 'same model' ? 'deepseek-v4-pro[1m]' : 'old-model'
      if (state !== 'missing metadata') Object.assign(launchInfo, {
        runtimeProviderId: state === 'unrelated' ? 'other' : providerId, runtimeModelId: modelId,
        ...(state === 'protected' && { runtimePreserveProvider: true }),
      })
      handleWebSocket.open(ws)
      handleWebSocket.message(ws, JSON.stringify({
        type: 'set_runtime_config', providerId, modelId, preserveProvider: false, runtimeRequestId: 'restore',
      }))
      await migrationMaintenance.drain()
      expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID', runtimeRequestId: 'restore' }))
      expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
      expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
    },
  )

  it('does not treat a new empty session as a deleted legacy selection', async () => {
    running = false
    launchInfo.transcriptMessageCount = 0
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_runtime_config', providerId: 'deleted', modelId: 'retired' }))
    await migrationMaintenance.drain()
    expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
    expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
  })

  it('keeps the acknowledged replacement when a legacy replay races a change of default', async () => {
    running = false
    Object.assign(launchInfo, { runtimeProviderId: 'deleted', runtimeModelId: 'retired' })
    handleWebSocket.open(ws)
    const selection = JSON.stringify({ type: 'set_runtime_config', providerId: 'deleted', modelId: 'retired' })
    handleWebSocket.message(ws, selection)
    await migrationMaintenance.drain()
    spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({ providers, activeId: 'provider-b', providerOrder: [] })
    spyOn(ProviderService.prototype, 'getManagedSettings').mockResolvedValue({ model: 'deepseek-v4-flash' })
    handleWebSocket.message(ws, selection)
    await migrationMaintenance.drain()
    const replacement = { providerId: 'provider-a', modelId: 'deepseek-v4-pro' }
    expect(sent.filter(frame => frame.type === 'runtime_config_applied')).toMatchObject([replacement, replacement])
    expect(sessionService.appendSessionMetadata).toHaveBeenCalledTimes(1)
  })

  it.each(['retired', undefined])('requires explicit replacement of a saved protected selection (%s)', async providerId => {
    running = false
    Object.assign(launchInfo, {
      runtimePreserveProvider: true, runtimeProviderId: providerId, runtimeModelId: 'retired-model',
    })
    await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ statusCode: 409 })
    expect(ProviderService.prototype.getManagedSettings).not.toHaveBeenCalled()
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_runtime_config', providerId: 'provider-a', modelId: 'deepseek-v4-pro' }))
    await migrationMaintenance.drain()
    expect(launchInfo).toMatchObject({
      runtimeProviderId: 'provider-a', runtimeModelId: 'deepseek-v4-pro', runtimePreserveProvider: false,
    })
    expect(sent.filter(frame => frame.type === 'runtime_config_applied')).toMatchObject([
      { providerId: 'provider-a', modelId: 'deepseek-v4-pro' },
    ])
  })

  it.each(['placeholder', 'no transcript'] as const)('acknowledges the first protected model in an empty session (%s)', async state => {
    running = false
    launchInfo.transcriptMessageCount = 0
    if (state === 'no transcript') spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
    const { provider } = useAccountProvider({
      kind: 'echoflowsihub-app-oauth', subject: 'test-owner', bindingId: 'test-binding',
      models: [{ id: 'account-model', protocol: 'openai_responses' }],
    })
    const selection = { providerId: provider.id, modelId: 'account-model' }
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_runtime_config', ...selection, preserveProvider: true }))
    await migrationMaintenance.drain()
    expect(sent.filter(frame => frame.type === 'runtime_config_applied')).toEqual([
      { type: 'runtime_config_applied', configVersion: 1, ...selection },
    ])
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'error' }))
    expect(sessionService.appendSessionMetadata).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      runtimeProviderId: selection.providerId, runtimeModelId: selection.modelId, runtimePreserveProvider: true,
    }))
    expect(launchInfo.claudeFastMode).toBeUndefined()
    expect(launchInfo.ultracode).toBeUndefined()
    expect(await getRuntimeSettings(sessionId)).toMatchObject({ providerId: provider.id, model: 'account-model' })
    handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
    await flushMicrotasks()
    expect(sent.filter(frame => frame.type === 'runtime_config_applied')).toHaveLength(2)
    expect(conversationService.startSession).not.toHaveBeenCalled()
  })

  it.each([true, false])('confirms the first account choice immediately after POST /api/sessions (persist %s)', async persist => {
    mock.restore()
    const { handleSessionsApi } = await import('../api/sessions.js')
    spyOn(sessionService, 'shouldPersistSession').mockReturnValue(persist)
    await signInMainFixture('fixture')
    const service = new ProviderService()
    const modelId = 'free-model'
    const providerId = await service.configureEchoFlowMainFree({
      kind: 'echoflow-main-free', accountId: 'fixture', tokenId: '9', tokenName: 'fixture', freeModels: [modelId],
    }, modelId, new AbortController().signal, undefined)
    const url = new URL('http://127.0.0.1/api/sessions')
    const response = await handleSessionsApi(new Request(url, {
      method: 'POST', body: JSON.stringify({ workDir: root, requestId: crypto.randomUUID() }),
    }), url, ['api', 'sessions'])
    expect(response.status).toBe(201)
    const { sessionId } = await response.json() as { sessionId: string }
    ws.data.sessionId = sessionId
    expect(await sessionService.getSessionLaunchInfo(sessionId)).toMatchObject({ transcriptMessageCount: 0 })
    const runtimeRequestId = crypto.randomUUID()
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_runtime_config', providerId, modelId, preserveProvider: true, runtimeRequestId }))
    await migrationMaintenance.drain()
    expect(sent.filter(frame => frame.type === 'runtime_config_applied')).toEqual([
      { type: 'runtime_config_applied', providerId, modelId, configVersion: 1, runtimeRequestId },
    ])
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'error' }))
    const info = await sessionService.getSessionLaunchInfo(sessionId)
    expect(info).toMatchObject({
      transcriptMessageCount: 0, runtimeProviderId: providerId, runtimeModelId: modelId, runtimePreserveProvider: true,
    })
    expect(info?.runtimeAccountRevision).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(sent)).not.toContain(info!.runtimeAccountRevision!)
    expect(info).not.toHaveProperty('runtimeRequestId')
    if (persist) {
      const restarted = new SessionService()
      const summary = await restarted.getSessionSummary(sessionId)
      expect(summary?.runtimePreserveProvider).toBe(true)
      expect(summary).not.toHaveProperty('runtimeAccountRevision')
      expect((await restarted.getSessionLaunchInfo(sessionId))?.runtimeAccountRevision).toBe(info!.runtimeAccountRevision)
      expect(await Bun.file(info!.filePath).text()).not.toContain(runtimeRequestId)
    }
    expect(await getRuntimeSettings(sessionId)).toMatchObject({
      providerId, model: modelId, runtimeAccountRevision: info!.runtimeAccountRevision,
    })
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_runtime_config', providerId: null, modelId: 'claude-sonnet-4-6' }))
    await migrationMaintenance.drain()
    const cleared = await (persist ? new SessionService() : sessionService).getSessionLaunchInfo(sessionId)
    expect(cleared?.runtimeProviderId).toBeNull()
    expect(cleared?.runtimePreserveProvider).not.toBe(true)
    expect(cleared?.runtimeAccountRevision).toBeUndefined()
  })

  it('correlates each protected request once and omits the ID from sync and runtime settings', async () => {
    running = false
    const { provider } = useAccountProvider({
      kind: 'echoflow-main-free', accountId: 'fixture', tokenId: '9', tokenName: 'fixture', freeModels: ['free'],
    })
    const selection = { providerId: provider.id, modelId: 'free' }
    const config = { type: 'set_runtime_config', ...selection, preserveProvider: true }
    const applied = { type: 'runtime_config_applied', ...selection, configVersion: 1 }
    handleWebSocket.open(ws)
    for (const runtimeRequestId of ['first.choice-1', 'second_choice:2']) {
      handleWebSocket.message(ws, JSON.stringify({ ...config, runtimeRequestId }))
    }
    await migrationMaintenance.drain()
    handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
    await flushMicrotasks()
    expect(sent.filter(frame => frame.type === applied.type)).toEqual([
      { ...applied, runtimeRequestId: 'first.choice-1' }, { ...applied, runtimeRequestId: 'second_choice:2' }, applied,
    ])
    expect(launchInfo).not.toHaveProperty('runtimeRequestId')
    expect(await getRuntimeSettings(sessionId)).not.toHaveProperty('runtimeRequestId')
  })

  it.each(['validation', 'post-write'] as const)('returns the failed %s request only to A while B is queued', async stage => {
    running = false
    const { provider } = useAccountProvider({
      kind: 'echoflow-main-free', tokenId: '9', tokenName: 'fixture', freeModels: ['a', 'b'],
    })
    const peer: Record<string, unknown>[] = []
    handleWebSocket.open(ws)
    handleWebSocket.open({ ...ws, data: { ...ws.data }, send: raw => peer.push(JSON.parse(String(raw))) })
    const first = deferred()
    const release = deferred()
    spyOn(sessionService, 'getSessionLaunchInfo').mockImplementationOnce(async () => {
      first.resolve()
      await release.promise
      return launchInfo
    })
    if (stage === 'post-write') {
      spyOn(sessionService, 'appendSessionMetadata').mockImplementationOnce(async (_id, metadata) => {
        Object.assign(launchInfo, metadata)
        if (provider.credentialSource.kind === 'echoflow-main-free') provider.credentialSource.freeModels = ['b']
      })
    }
    const select = (modelId: string, runtimeRequestId: string) => handleWebSocket.message(ws, JSON.stringify({
      type: 'set_runtime_config', providerId: provider.id, modelId, preserveProvider: true, runtimeRequestId,
    }))
    select(stage === 'validation' ? 'retired' : 'a', 'request-A')
    await first.promise
    select('b', 'request-B')
    release.resolve()
    await migrationMaintenance.drain()
    expect(sent.filter(frame => frame.type === 'error' || frame.type === 'runtime_config_applied')).toMatchObject([
      { type: 'error', code: 'RUNTIME_CONFIG_INVALID', runtimeRequestId: 'request-A' },
      { type: 'runtime_config_applied', modelId: 'b', runtimeRequestId: 'request-B' },
    ])
    expect(peer.some(frame => 'runtimeRequestId' in frame)).toBe(false)
    expect(launchInfo).not.toHaveProperty('runtimeRequestId')
  })

  it('advertises request IDs before replaying an uncorrelated saved selection on connect', async () => {
    running = false
    const { provider } = useAccountProvider({
      kind: 'echoflow-main-free', tokenId: '9', tokenName: 'fixture', freeModels: ['free'],
    })
    const selection = { providerId: provider.id, modelId: 'free' }
    Object.assign(launchInfo, { runtimeProviderId: provider.id, runtimeModelId: 'free', runtimePreserveProvider: true })
    handleWebSocket.open(ws)
    await flushMicrotasks()
    expect(sent[0]).toMatchObject({ type: 'connected', sessionId, runtimeRequestIds: true })
    const runtimeRequestId = crypto.randomUUID()
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_runtime_config', ...selection, preserveProvider: true, runtimeRequestId }))
    await migrationMaintenance.drain()
    const snapshot = { type: 'runtime_config_applied', ...selection, configVersion: 0 }
    expect(sent.filter(frame => frame.type === snapshot.type)).toEqual([snapshot, { ...snapshot, runtimeRequestId }])
    expect(launchInfo.runtimeAccountRevision).toBe(createHash('sha256')
      .update(JSON.stringify([provider.id, 'echoflow-main-free', undefined, '9', undefined])).digest('hex'))
  })

  it('admits a naturally expired device grant only for the live owner and leaves renewal to inference', async () => {
    running = false
    await signInMainFixture('original', Date.now() - 1)
    const provider = {
      ...providers[0]!,
      credentialSource: {
        kind: 'echoflow-main-free' as const, accountId: 'original', tokenId: '9', tokenName: 'app', freeModels: ['free'],
      },
    }
    spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({
      providers: [provider], activeId: provider.id, providerOrder: [provider.id],
    })
    const login = spyOn(echoFlowAccountService, 'liveSessionCredential')
      .mockReturnValue({ kind: 'session', userId: 'original', cookie: 'session=fixture' })
    const renew = spyOn(echoFlowMainFreeService, 'ensureAttest').mockRejectedValue(new Error('unexpected renewal'))
    expect(await echoFlowMainFreeService.hasLocalCredential('original', '9')).toBe(false)
    const selection = { providerId: provider.id, modelId: 'free' }
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'set_runtime_config', ...selection, preserveProvider: true, runtimeRequestId: 'selected',
    }))
    await migrationMaintenance.drain()
    expect(sent).toContainEqual(expect.objectContaining({ type: 'runtime_config_applied', ...selection, runtimeRequestId: 'selected' }))
    expect(await getRuntimeSettings(sessionId)).toMatchObject({ providerId: provider.id, model: 'free' })
    login.mockReturnValue(null)
    await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ code: 'RUNTIME_CONFIG_INVALID' })
    login.mockReturnValue({ kind: 'session', userId: 'other', cookie: 'session=other' })
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message', content: 'private', clientMessageId: 'draft', runtimeRequestId: 'selected',
    }))
    await migrationMaintenance.drain()
    expect(send).not.toHaveBeenCalled()
    expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft', retryable: true }))
    expect(renew).not.toHaveBeenCalled()
  })

  for (const kind of ['echoflow-main-free', 'echoflowsihub-app-oauth'] as const) {
    describe('current login for ' + kind, () => {
      const modelId = providers[0]!.models.main
      function accountProvider(owner: string) {
        // Both accounts offer the same model and even the same station token ID.
        const credentialSource = (kind === 'echoflow-main-free'
          ? { kind, accountId: owner, tokenId: '9', tokenName: 'fixture', freeModels: [modelId], keyRevision: crypto.randomUUID() }
          : { kind, subject: owner, bindingId: 'binding-' + owner, grantId: crypto.randomUUID(),
              models: [{ id: modelId, protocol: 'anthropic_messages' }] }) satisfies ProviderCredentialSource
        return { ...providers[0]!, id: 'provider-' + owner, credentialSource }
      }
      const a = accountProvider('a')
      const b = accountProvider('b')
      const selection = { providerId: a.id, modelId }
      const request = {
        type: 'set_runtime_config', ...selection, preserveProvider: true,
        runtimeRequestId: 'selected-a', editRevision: providerEditRevision(a),
      }
      const message = { type: 'user_message', content: 'stay with A', clientMessageId: 'draft' }
      let index: { providers: typeof a[]; activeId: string; providerOrder: string[] }

      async function login({ credentialSource: source }: typeof a) {
        if (source.kind === 'echoflow-main-free') return signInMainFixture(source.accountId)
        const directory = getEchoFlowInternalDir(join(root, '.claude'))
        await mkdir(directory, { recursive: true })
        await writeFile(join(directory, 'echoflowsihub-app-oauth.json'), JSON.stringify({
          schemaVersion: 1, issuer: ECHOFLOWSIHUB_OAUTH.issuer, clientId: ECHOFLOWSIHUB_OAUTH.client_id, scope: ECHOFLOWSIHUB_OAUTH.scope,
          subject: source.subject, bindingId: source.bindingId, grantId: source.grantId,
          accessToken: 'fixture-access', refreshToken: 'fixture-refresh', expiresAt: Date.now() + 3_600_000,
        }))
      }

      beforeEach(async () => {
        running = false
        index = { providers: [a, b], activeId: a.id, providerOrder: [a.id, b.id] }
        spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue(index)
        spyOn(ProviderService.prototype, 'getProvider').mockImplementation(async id => {
          const provider = index.providers.find(entry => entry.id === id)
          if (!provider) throw new Error('Unknown fixture provider')
          return provider
        })
        await login(a)
        expect(await hasCurrentProviderAccount(a)).toBe(true)
      })

      if (kind === 'echoflowsihub-app-oauth') {
        // A peer publishes the verified listing without rewriting providers.json.
        // The WS service must observe this even with the original grant and edit revision.
        async function retireModel() {
          const source = a.credentialSource
          if (source.kind !== 'echoflowsihub-app-oauth') throw new Error('Expected the OAuth fixture')
          const { issuer, client_id } = ECHOFLOWSIHUB_OAUTH
          const resources = new Map<string, unknown>([
            ['/api/v1/app-oauth/me', {
              issuer, client_id, sub: source.subject, status: 'active',
              binding: { id: source.bindingId, status: 'active', group_id: 1 },
            }],
            ['/api/v1/app-oauth/channel', { client_id, base_url: issuer, group_id: 1, api_key: 'sk-app.fixture' }],
            ['/v1/models', [{ id: 'replacement', protocol: 'anthropic_messages' }]],
          ])
          const previous = axios.defaults.adapter
          axios.defaults.adapter = async config => {
            const url = new URL(config.url!)
            if (url.origin !== issuer || !resources.has(url.pathname)) throw new Error('Unexpected OAuth request')
            const data = resources.get(url.pathname)
            resources.delete(url.pathname)
            return { config, status: 200, statusText: 'OK', headers: {}, data: { data } }
          }
          try {
            await new EchoFlowSiHubOAuthService().syncModels(source.subject, source.bindingId, new AbortController().signal)
          } finally {
            axios.defaults.adapter = previous
          }
          expect(resources.size).toBe(0)
          expect(await hasCurrentProviderAccount(a)).toBe(true)
          expect(providerEditRevision(a)).toBe(request.editRevision)
          expect(echoFlowSiHubOAuthService.canRunModel(source, modelId)).toBe(false)
        }

        it.each(['default', 'startup'] as const)('refuses a model retired by a verified catalog during %s', async stage => {
          if (stage === 'default') {
            spyOn(SettingsService.prototype, 'getPermissionMode').mockImplementationOnce(async () => {
              await retireModel()
              return 'default'
            })
          } else {
            Object.assign(launchInfo, {
              runtimeProviderId: a.id, runtimeModelId: modelId, runtimePreserveProvider: true,
              runtimeAccountRevision: runtimeProviderBinding(a)!.runtimeAccountRevision,
            })
            spyOn(SettingsService.prototype, 'getUserSettings').mockImplementationOnce(async () => {
              await retireModel()
              return {}
            })
          }
          await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ code: 'RUNTIME_CONFIG_INVALID' })
        })

        it('refuses a model retired by a verified catalog on reconnect', async () => {
          Object.assign(launchInfo, {
            runtimeProviderId: a.id, runtimeModelId: modelId, runtimePreserveProvider: true,
            runtimeAccountRevision: runtimeProviderBinding(a)!.runtimeAccountRevision,
          })
          await retireModel()
          await openAndWaitForRuntime()
          expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
          expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
          expect(conversationService.startSession).not.toHaveBeenCalled()
        })

        it.each(['selection', 'confirmation'] as const)('refuses a model retired by a verified catalog at %s', async stage => {
          if (stage === 'selection') await retireModel()
          else {
            spyOn(sessionService, 'appendSessionMetadata').mockImplementationOnce(async (_id, metadata) => {
              Object.assign(launchInfo, metadata)
              await retireModel()
            })
          }
          handleWebSocket.open(ws)
          handleWebSocket.message(ws, JSON.stringify(request))
          await migrationMaintenance.drain()
          expect(sessionService.appendSessionMetadata).toHaveBeenCalledTimes(stage === 'selection' ? 0 : 1)
          expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID', runtimeRequestId: request.runtimeRequestId }))
          expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
          expect(conversationService.startSession).not.toHaveBeenCalled()
        })

        it('refuses a model retired by a verified catalog before the first write', async () => {
          handleWebSocket.open(ws)
          handleWebSocket.message(ws, JSON.stringify(request))
          await migrationMaintenance.drain()
          expect(sent).toContainEqual(expect.objectContaining({ type: 'runtime_config_applied', runtimeRequestId: request.runtimeRequestId }))
          spyOn(conversationService, 'getSessionRuntimeSelection').mockImplementation(() => running ? selection : undefined)
          const committed = mock(() => {})
          spyOn(conversationService, 'sendMessage').mockImplementation(async (_id, _text, _files, options) => {
            await retireModel()
            if (options?.beforeSend && !await options.beforeSend()) return false
            committed()
            return true
          })
          handleWebSocket.message(ws, JSON.stringify({ ...message, runtimeRequestId: request.runtimeRequestId }))
          await migrationMaintenance.drain()
          expect(conversationService.sendMessage).toHaveBeenCalledTimes(1)
          expect(committed).not.toHaveBeenCalled()
          expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID', runtimeRequestId: request.runtimeRequestId }))
          expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft', retryable: true }))
        })
      }

      it('rejects the unchanged editor revision until the user selects the signed-in account', async () => {
        await login(b)
        expect(await hasCurrentProviderAccount(a)).toBe(false)
        expect(await hasCurrentProviderAccount(b)).toBe(true)
        expect(providerEditRevision(a)).toBe(request.editRevision)
        const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
        spyOn(conversationService, 'getSessionRuntimeSelection').mockImplementation(() =>
          running ? { providerId: b.id, modelId } : undefined)
        handleWebSocket.open(ws)
        handleWebSocket.message(ws, JSON.stringify(request))
        handleWebSocket.message(ws, JSON.stringify(message))
        await migrationMaintenance.drain()
        expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID', runtimeRequestId: request.runtimeRequestId }))
        expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft', retryable: true }))
        expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
        expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
        expect(conversationService.startSession).not.toHaveBeenCalled()
        expect(send).not.toHaveBeenCalled()

        handleWebSocket.message(ws, JSON.stringify({
          ...request, providerId: b.id, runtimeRequestId: 'selected-b', editRevision: providerEditRevision(b),
        }))
        await migrationMaintenance.drain()
        expect(sent).toContainEqual(expect.objectContaining({
          type: 'runtime_config_applied', providerId: b.id, modelId, runtimeRequestId: 'selected-b',
        }))
        handleWebSocket.message(ws, JSON.stringify({ ...message, content: 'new input', runtimeRequestId: 'selected-b' }))
        await migrationMaintenance.drain()
        expect(send.mock.calls.map(call => call[1])).toEqual(['new input'])
      })

      it('withholds the numbered confirmation when login changes during the metadata write', async () => {
        spyOn(sessionService, 'appendSessionMetadata').mockImplementation(async (_id, metadata) => {
          Object.assign(launchInfo, metadata)
          await login(b)
        })
        handleWebSocket.open(ws)
        handleWebSocket.message(ws, JSON.stringify(request))
        await migrationMaintenance.drain()
        expect(sessionService.appendSessionMetadata).toHaveBeenCalledTimes(1)
        expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
        expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID', runtimeRequestId: request.runtimeRequestId }))
      })

      it.each([true, false])('blocks cold restore without falling through to B (saved revision %s)', async marked => {
        Object.assign(launchInfo, {
          runtimeProviderId: a.id, runtimeModelId: modelId,
          ...(marked && { runtimePreserveProvider: true, runtimeAccountRevision: runtimeProviderBinding(a)!.runtimeAccountRevision }),
        })
        await login(b)
        index.activeId = b.id
        await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ code: 'RUNTIME_CONFIG_INVALID' })
        const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
        await openAndWaitForRuntime()
        handleWebSocket.message(ws, JSON.stringify(message))
        await migrationMaintenance.drain()
        expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
        expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
        expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft', retryable: true }))
        expect(conversationService.startSession).not.toHaveBeenCalled()
        expect(send).not.toHaveBeenCalled()
        // A legacy route is still an account even when its login is unavailable.
        // A later deletion must not enable the ordinary, unlike-model fallback.
        __resetWebSocketHandlerStateForTests()
        const paid = { ...providers[1]!, id: 'paid-default' }
        spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({
          providers: [paid], activeId: paid.id, providerOrder: [paid.id],
        })
        spyOn(ProviderService.prototype, 'getManagedSettings').mockResolvedValue({ model: paid.models.main })
        await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ code: 'RUNTIME_CONFIG_INVALID' })
        expect(launchInfo.runtimeAccountRevision).toBe(runtimeProviderBinding(a)!.runtimeAccountRevision)
      })

      it('refuses a saved login that changes during the startup settings read', async () => {
        Object.assign(launchInfo, {
          runtimeProviderId: a.id, runtimeModelId: modelId, runtimePreserveProvider: true,
          runtimeAccountRevision: runtimeProviderBinding(a)!.runtimeAccountRevision,
        })
        spyOn(SettingsService.prototype, 'getUserSettings').mockImplementationOnce(async () => {
          await login(b)
          return {}
        })
        await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ code: 'RUNTIME_CONFIG_INVALID' })
      })

      it('rechecks the unchanged default after the last settings read', async () => {
        spyOn(SettingsService.prototype, 'getPermissionMode').mockImplementationOnce(async () => {
          await login(b)
          return 'default'
        })
        await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ code: 'RUNTIME_CONFIG_INVALID' })
        index.activeId = b.id
        expect(await getRuntimeSettings(sessionId)).toMatchObject({ providerId: b.id, model: modelId })
      })

      it.each(['warm admission', 'attachment write'] as const)('checks the login again at %s', async stage => {
        spyOn(conversationService, 'getSessionRuntimeSelection').mockImplementation(() => running ? selection : undefined)
        const committed = mock(() => {})
        const send = spyOn(conversationService, 'sendMessage').mockImplementation(async (_id, _text, _files, options) => {
          if (stage === 'attachment write') await login(b)
          if (options?.beforeSend && !await options.beforeSend()) return false
          if (!options?.canSend?.()) return false
          committed()
          return true
        })
        handleWebSocket.open(ws)
        handleWebSocket.message(ws, JSON.stringify(request))
        await migrationMaintenance.drain()
        expect(sent).toContainEqual(expect.objectContaining({ type: 'runtime_config_applied', runtimeRequestId: request.runtimeRequestId }))
        running = true
        if (stage === 'warm admission') await login(b)
        handleWebSocket.message(ws, JSON.stringify({ ...message, runtimeRequestId: request.runtimeRequestId }))
        await migrationMaintenance.drain()
        expect(committed).not.toHaveBeenCalled()
        expect(send).toHaveBeenCalledTimes(stage === 'warm admission' ? 0 : 1)
        expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID', runtimeRequestId: request.runtimeRequestId }))
        expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft', retryable: true }))
        expect(getSessionTurnState(sessionId)).toBe('idle')
      })
    })
  }

  describe('local account revision across restarts', () => {
    const modelId = 'deepseek-v4-flash'
    const owner = 'fixture-owner'
    const token = 'fixture-token'
    const binding = 'fixture-binding'
    const initial = crypto.randomUUID()
    const changed = crypto.randomUUID()
    const cases = [
      {
        route: 'dedicated OAuth',
        source: (grantId: string): ProviderCredentialSource => ({
          kind: 'echoflowsihub-app-oauth', subject: owner, bindingId: binding, grantId,
          models: [{ id: modelId, protocol: 'anthropic_messages' }],
        }),
        identity: [owner, binding],
      },
      {
        route: 'main free',
        source: (keyRevision: string): ProviderCredentialSource => ({
          kind: 'echoflow-main-free', accountId: owner, tokenId: token, tokenName: 'app', keyRevision, freeModels: [modelId],
        }),
        identity: [owner, token],
      },
      ...(['main', 'dedicated'] as const).map(endpoint => ({
        route: endpoint + ' key',
        source: (keyRevision: string): ProviderCredentialSource => ({
          kind: 'echoflow-token', endpoint, accountId: owner, tokenId: token, tokenName: 'app', keyRevision,
          ...(endpoint === 'dedicated' && { personal: true as const }),
        }),
        identity: [endpoint, owner, token, endpoint === 'dedicated' ? true : undefined],
      })),
    ]

    for (const { route, source, identity } of cases) {
      const digest = (provider: { id: string; apiKey: string }, revision: string) => {
        const { kind } = source(revision)
        const hash = kind === 'echoflow-token' ? createHmac('sha256', provider.apiKey) : createHash('sha256')
        return hash.update(JSON.stringify([provider.id, kind, ...identity, revision])).digest('hex')
      }

      it('refuses the first automatic restore of a changed ' + route + ' even with the latest editor revision', async () => {
        running = false
        const { provider } = useAccountProvider(source(changed))
        const selection = { providerId: provider.id, modelId }
        const before = digest(provider, initial)
        const after = digest(provider, changed)
        Object.assign(launchInfo, {
          runtimeProviderId: provider.id, runtimeModelId: modelId, runtimePreserveProvider: true, runtimeAccountRevision: before,
        })
        const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
        spyOn(conversationService, 'getSessionRuntimeSelection').mockImplementation(() => running ? selection : undefined)
        const config = {
          type: 'set_runtime_config', ...selection, preserveProvider: true, editRevision: providerEditRevision(provider),
          // A client-supplied value must neither authorize a restore nor reach the metadata writer.
          runtimeAccountRevision: after,
        }
        handleWebSocket.open(ws)
        handleWebSocket.message(ws, JSON.stringify({ ...config, runtimeRequestId: 'automatic' }))
        handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'old input', clientMessageId: 'draft' }))
        await migrationMaintenance.drain()
        expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
        expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft', retryable: true }))
        expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
        expect(launchInfo.runtimeAccountRevision).toBe(before)
        expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
        expect(conversationService.startSession).not.toHaveBeenCalled()
        expect(send).not.toHaveBeenCalled()

        handleWebSocket.message(ws, JSON.stringify({ ...config, runtimeRequestId: 'reselected', runtimeAccountRevision: before }))
        await migrationMaintenance.drain()
        expect(launchInfo.runtimeAccountRevision).toBe(after)
        expect(sent.filter(frame => frame.type === 'runtime_config_applied')).toMatchObject([
          { ...selection, runtimeRequestId: 'reselected' },
        ])
        handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'fresh', runtimeRequestId: 'reselected' }))
        await migrationMaintenance.drain()
        expect(conversationService.startSession).toHaveBeenCalledWith(sessionId, root, expect.any(String), expect.objectContaining({
          providerId: provider.id, model: modelId, runtimePreserveProvider: true, runtimeAccountRevision: after,
        }))
        expect(send.mock.calls.map(call => call[1])).toEqual(['fresh'])
        const output = JSON.stringify(sent)
        for (const hidden of [before, after, 'runtimeAccountRevision', 'keyRevision', owner, binding, token, initial, changed, provider.apiKey]) {
          expect(output).not.toContain(hidden)
        }
      })

      it('restores an unchanged ' + route + ' after renewal and refuses a later version change on cold read', async () => {
        running = false
        const { provider } = useAccountProvider(source(initial))
        const revision = digest(provider, initial)
        Object.assign(launchInfo, {
          runtimeProviderId: provider.id, runtimeModelId: modelId, runtimePreserveProvider: true, runtimeAccountRevision: revision,
        })
        provider.name = 'Updated display name'
        if (provider.credentialSource.kind === 'echoflowsihub-app-oauth') provider.apiKey = 'renewed-channel-fixture'
        const settings = await getRuntimeSettings(sessionId)
        expect(settings).toMatchObject({ providerId: provider.id, model: modelId, runtimeAccountRevision: revision })
        expect(JSON.stringify(settings)).not.toContain(provider.apiKey)
        __resetWebSocketHandlerStateForTests()
        provider.credentialSource = source(changed)
        await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ code: 'RUNTIME_CONFIG_INVALID' })
        expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
        expect(ProviderService.prototype.getManagedSettings).not.toHaveBeenCalled()
      })
    }

    it.each(['main', 'dedicated'] as const)(
      'blocks a cold draft after a legacy writer changes only the %s apiKey', async endpoint => {
        running = false
        const { provider } = useAccountProvider({
          kind: 'echoflow-token', endpoint, accountId: owner, tokenId: token, tokenName: 'app', keyRevision: initial,
          ...(endpoint === 'dedicated' && { personal: true as const }),
        })
        const selection = { providerId: provider.id, modelId }
        const original = runtimeProviderBinding(provider)!.runtimeAccountRevision
        Object.assign(launchInfo, {
          runtimeProviderId: provider.id, runtimeModelId: modelId, runtimePreserveProvider: true, runtimeAccountRevision: original,
        })
        expect(await getRuntimeSettings(sessionId)).toMatchObject({ runtimeAccountRevision: original })
        __resetWebSocketHandlerStateForTests()
        provider.apiKey = 'fixture-replaced-by-older-writer'
        const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
        spyOn(conversationService, 'getSessionRuntimeSelection').mockImplementation(() => running ? selection : undefined)
        handleWebSocket.open(ws)
        await flushMicrotasks()
        const replay = { type: 'set_runtime_config', ...selection, preserveProvider: true, editRevision: providerEditRevision(provider) }
        handleWebSocket.message(ws, JSON.stringify({ ...replay, runtimeRequestId: 'restore' }))
        handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'old draft', clientMessageId: 'draft' }))
        await migrationMaintenance.drain()
        expect(send).not.toHaveBeenCalled()
        expect(conversationService.startSession).not.toHaveBeenCalled()
        expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
        expect(launchInfo.runtimeAccountRevision).toBe(original)
        expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
        expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID', runtimeRequestId: 'restore' }))
        expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft', retryable: true }))
        handleWebSocket.message(ws, JSON.stringify({ ...replay, runtimeRequestId: 'reselected' }))
        await migrationMaintenance.drain()
        expect(sent).toContainEqual(expect.objectContaining({ type: 'runtime_config_applied', runtimeRequestId: 'reselected' }))
        expect(launchInfo.runtimeAccountRevision).not.toBe(original)
        expect(launchInfo.runtimeAccountRevision).toBe(runtimeProviderBinding(provider)!.runtimeAccountRevision)
        expect(JSON.stringify([sent, launchInfo])).not.toContain(provider.apiKey)
        expect(send).not.toHaveBeenCalled()
      },
    )

    it('keeps an invalid saved revision blocked through connect and the first protected replay', async () => {
      running = false
      const { provider } = useAccountProvider(cases[0]!.source(initial))
      Object.assign(launchInfo, {
        runtimeProviderId: provider.id, runtimeModelId: modelId, runtimePreserveProvider: true, runtimeAccountRevision: 'invalid',
      })
      await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ code: 'RUNTIME_CONFIG_INVALID' })
      handleWebSocket.open(ws)
      await flushMicrotasks()
      const replay = {
        type: 'set_runtime_config', providerId: provider.id, modelId, preserveProvider: true,
        editRevision: providerEditRevision(provider), runtimeRequestId: 'automatic',
      }
      handleWebSocket.message(ws, JSON.stringify(replay))
      await migrationMaintenance.drain()
      expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
      expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
      expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
      handleWebSocket.message(ws, JSON.stringify({ ...replay, runtimeRequestId: 'retry' }))
      await migrationMaintenance.drain()
      expect(launchInfo.runtimeAccountRevision).toMatch(/^[a-f0-9]{64}$/)
      expect(sent).toContainEqual(expect.objectContaining({ type: 'runtime_config_applied', runtimeRequestId: 'retry' }))
    })

    it('requires a new request on the rejecting connection and the same replacement grant', async () => {
      running = false
      const { provider } = useAccountProvider(cases[0]!.source(changed))
      Object.assign(launchInfo, {
        runtimeProviderId: provider.id, runtimeModelId: modelId, runtimePreserveProvider: true, runtimeAccountRevision: 'invalid',
      })
      const other: SessionConnection = { ...ws, data: { ...ws.data } }
      handleWebSocket.open(ws)
      handleWebSocket.open(other)
      const submit = (socket: SessionConnection, runtimeRequestId: string) => {
        handleWebSocket.message(socket, JSON.stringify({
          type: 'set_runtime_config', providerId: provider.id, modelId, preserveProvider: true,
          editRevision: providerEditRevision(provider), runtimeRequestId,
        }))
      }
      submit(ws, 'automatic')
      submit(ws, 'queued-before-refusal')
      await migrationMaintenance.drain()
      expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
      submit(ws, 'queued-before-refusal')
      submit(other, 'other-window')
      await migrationMaintenance.drain()
      expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
      provider.credentialSource = cases[0]!.source(crypto.randomUUID())
      submit(ws, 'different-grant')
      await migrationMaintenance.drain()
      expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
      expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
      submit(ws, 'explicit')
      await migrationMaintenance.drain()
      expect(sent.filter(frame => frame.runtimeRequestId)).toMatchObject([
        { type: 'error', runtimeRequestId: 'automatic' },
        { type: 'error', runtimeRequestId: 'queued-before-refusal' },
        { type: 'error', runtimeRequestId: 'queued-before-refusal' },
        { type: 'error', runtimeRequestId: 'other-window' },
        { type: 'error', runtimeRequestId: 'different-grant' },
        { type: 'runtime_config_applied', runtimeRequestId: 'explicit' },
      ])
      expect(sessionService.appendSessionMetadata).toHaveBeenCalledTimes(1)
    })

    it('pins the collaboration choice before a restart and refuses to inherit a replaced binding', async () => {
      running = false
      useOfflineCatalog()
      const stop = spyOn(conversationService, 'stopSessionAndWait').mockResolvedValue()
      const { provider } = useAccountProvider(cases[0]!.source(initial))
      const selection = { providerId: provider.id, modelId }
      await applyCollaborationRuntime(sessionId, selection)
      expect(launchInfo.runtimePreserveProvider).toBe(true)
      expect(launchInfo.runtimeAccountRevision).toMatch(/^[a-f0-9]{64}$/)
      const resolved = await getCollaborationRuntime(sessionId)
      expect(resolved).toEqual(selection)
      expect(sessionRuntimeMetadata(resolved).runtimeAccountRevision).toBe(launchInfo.runtimeAccountRevision)
      __resetWebSocketHandlerStateForTests()
      provider.credentialSource = cases[0]!.source(changed)
      await expect(getCollaborationRuntime(sessionId)).rejects.toMatchObject({ code: 'RUNTIME_CONFIG_INVALID' })
      await expect(applyCollaborationRuntime(sessionId, selection)).rejects.toMatchObject({ code: 'RUNTIME_CONFIG_INVALID' })
      expect(stop).toHaveBeenCalledTimes(1)
      expect(sessionService.appendSessionMetadata).toHaveBeenCalledTimes(1)
    })

    it.each(['old record', 'live without override', 'changed during lookup'] as const)(
      'refuses to inherit a newer collaboration account from a %s', async state => {
        running = state === 'live without override'
        useOfflineCatalog()
        const { provider, list } = useAccountProvider(cases[0]!.source(initial))
        const selection = { providerId: provider.id, modelId }
        Object.assign(launchInfo, { runtimeProviderId: provider.id, runtimeModelId: modelId })
        if (state === 'old record') {
          const first = await getCollaborationRuntime(sessionId)
          expect(sessionRuntimeMetadata(first).runtimeAccountRevision).toBe(runtimeProviderBinding(provider)!.runtimeAccountRevision)
        } else {
          Object.assign(launchInfo, { runtimePreserveProvider: true, runtimeAccountRevision: runtimeProviderBinding(provider)!.runtimeAccountRevision })
          if (running) spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue(selection)
        }
        if (state === 'changed during lookup') {
          // The first catalog read still sees the old grant. The WS recheck sees its replacement.
          list.mockResolvedValueOnce({ providers: [{ ...provider }], activeId: provider.id, providerOrder: [provider.id] })
          spyOn(echoFlowSiHubOAuthService, 'requestBinding').mockResolvedValueOnce({ subject: owner, bindingId: binding, grantId: initial })
        }
        provider.credentialSource = cases[0]!.source(changed)
        await expect(getCollaborationRuntime(sessionId)).rejects.toMatchObject({ code: 'RUNTIME_CONFIG_INVALID' })
      },
    )

    it('binds collaboration to the active account while a different model is deferred', async () => {
      useOfflineCatalog()
      const { provider } = useAccountProvider(cases[0]!.source(initial))
      const selection = { providerId: provider.id, modelId }
      const revision = runtimeProviderBinding(provider)!.runtimeAccountRevision
      Object.assign(launchInfo, {
        runtimeProviderId: provider.id, runtimeModelId: modelId, runtimePreserveProvider: true, runtimeAccountRevision: revision,
      })
      spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue(selection)
      handleWebSocket.open(ws)
      await flushMicrotasks()
      __markActiveTurnForTests(sessionId)
      for (const model of ['deepseek-v4-pro', 'deepseek-v4-flash']) {
        handleWebSocket.message(ws, JSON.stringify({
          type: 'set_runtime_config', providerId: 'provider-a', modelId: model,
        }))
        await drainTransitions()
      }
      expect(launchInfo.runtimeProviderId).toBe('provider-a')
      expect(sessionRuntimeMetadata(await getCollaborationRuntime(sessionId)).runtimeAccountRevision).toBe(revision)
      provider.credentialSource = cases[0]!.source(changed)
      await expect(getCollaborationRuntime(sessionId)).rejects.toMatchObject({ code: 'RUNTIME_CONFIG_INVALID' })
    })

    it.each(['cold confirmation', 'live confirmation', 'warm input', 'attachment write'] as const)(
      'checks the local revision again during %s even when both runtime IDs match', async stage => {
        running = stage !== 'cold confirmation'
        const { provider } = useAccountProvider(cases[1]!.source(initial))
        const selection = { providerId: provider.id, modelId }
        spyOn(conversationService, 'getSessionRuntimeSelection').mockImplementation(() => running ? selection : undefined)
        if (stage === 'cold confirmation') {
          spyOn(sessionService, 'appendSessionMetadata').mockImplementation(async (_id, metadata) => {
            Object.assign(launchInfo, metadata, { runtimeAccountRevision: 'invalid' })
          })
        }
        if (stage === 'live confirmation') {
          spyOn(conversationService, 'startSession').mockImplementation(async () => {
            running = true
            launchInfo.runtimeAccountRevision = 'invalid'
          })
        }
        const committed = mock(() => {})
        const send = spyOn(conversationService, 'sendMessage').mockImplementation(async (_id, _text, _files, options) => {
          if (stage === 'attachment write') launchInfo.runtimeAccountRevision = 'invalid'
          if (!await options?.beforeSend?.() || !options?.canSend?.()) return false
          committed()
          return true
        })
        handleWebSocket.open(ws)
        handleWebSocket.message(ws, JSON.stringify({
          type: 'set_runtime_config', ...selection, preserveProvider: true, runtimeRequestId: 'choice',
        }))
        await migrationMaintenance.drain()
        if (stage === 'warm input' || stage === 'attachment write') {
          expect(sent).toContainEqual(expect.objectContaining({ type: 'runtime_config_applied', runtimeRequestId: 'choice' }))
          if (stage === 'warm input') launchInfo.runtimeAccountRevision = 'invalid'
          handleWebSocket.message(ws, JSON.stringify({
            type: 'user_message', content: 'blocked', clientMessageId: 'draft', runtimeRequestId: 'choice',
          }))
          await migrationMaintenance.drain()
          expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft', retryable: true }))
          expect(send).toHaveBeenCalledTimes(stage === 'warm input' ? 0 : 1)
        } else {
          expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
        }
        expect(committed).not.toHaveBeenCalled()
        expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
      },
    )
  })

  it('rejects a stale first choice after a same-account grant change without publishing identity fields', async () => {
    running = false
    launchInfo.transcriptMessageCount = 0
    const source = {
      kind: 'echoflowsihub-app-oauth' as const, subject: 'fixture-owner', bindingId: 'fixture-binding',
      grantId: crypto.randomUUID(), models: [{ id: 'shared', protocol: 'openai_responses' as const }],
    }
    const { provider } = useAccountProvider(source)
    const selection = { providerId: provider.id, modelId: 'shared' }
    const request = {
      type: 'set_runtime_config', ...selection, preserveProvider: true, editRevision: providerEditRevision(provider),
      runtimeRequestId: 'stale',
    }
    const replacement = { ...source, grantId: crypto.randomUUID() }
    provider.credentialSource = replacement
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify(request))
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'blocked', clientMessageId: 'draft' }))
    await migrationMaintenance.drain()
    expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
    expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft' }))
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
    expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
    expect(conversationService.startSession).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    handleWebSocket.message(ws, JSON.stringify({
      ...request, runtimeRequestId: 'fresh', editRevision: providerEditRevision(provider),
    }))
    await migrationMaintenance.drain()
    expect(sent.filter(frame => frame.type === 'runtime_config_applied')).toEqual([
      { type: 'runtime_config_applied', ...selection, configVersion: 1, runtimeRequestId: 'fresh' },
    ])
    const output = JSON.stringify([sent, launchInfo])
    for (const value of [source.subject, source.bindingId, source.grantId, replacement.grantId, 'editRevision']) {
      expect(output).not.toContain(value)
    }
  })

  it('restarts a live CLI once for an explicit revision after same-owner reauthorization', async () => {
    const source = {
      kind: 'echoflowsihub-app-oauth' as const, subject: 'fixture', bindingId: 'binding', grantId: crypto.randomUUID(),
      models: [{ id: 'shared', protocol: 'openai_responses' as const }],
    }
    const { provider } = useAccountProvider(source)
    const selection = { providerId: provider.id, modelId: 'shared' }
    spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue(selection)
    handleWebSocket.open(ws)
    const select = (runtimeRequestId: string) => handleWebSocket.message(ws, JSON.stringify({
      type: 'set_runtime_config', ...selection, preserveProvider: true, runtimeRequestId, editRevision: providerEditRevision(provider),
    }))
    select('original')
    await migrationMaintenance.drain()
    provider.credentialSource = { ...source, grantId: crypto.randomUUID() }
    select('rebound')
    select('replay')
    await migrationMaintenance.drain()
    expect(conversationService.startSession).toHaveBeenCalledTimes(2)
    expect(sent.filter(frame => frame.type === 'runtime_config_applied')).toMatchObject([
      { ...selection, runtimeRequestId: 'original', configVersion: 1 },
      { ...selection, runtimeRequestId: 'rebound', configVersion: 2 },
      { ...selection, runtimeRequestId: 'replay', configVersion: 2 },
    ])
  })

  it.each(['selected', 'saved', 'restoring', 'queued', 'deferred', 'rejected'] as const)(
    'keeps an unnumbered account choice on its original socket after a peer switches to paid (%s)', async origin => {
      running = false
      const { provider } = useAccountProvider({
        kind: 'echoflow-main-free', accountId: 'owner', tokenId: '9', tokenName: 'app', freeModels: ['free'],
      })
      const free = { providerId: provider.id, modelId: 'free' }
      const paid = { providerId: providers[0]!.id, modelId: providers[0]!.models.main }
      const restore = origin === 'saved' || origin === 'restoring'
      if (restore) Object.assign(launchInfo, {
        runtimeProviderId: free.providerId, runtimeModelId: free.modelId, runtimePreserveProvider: true,
        runtimeAccountRevision: runtimeProviderBinding(provider)!.runtimeAccountRevision,
      })
      spyOn(sessionService, 'appendSessionMetadata').mockImplementation(async (_id, metadata) => {
        Object.assign(launchInfo, metadata)
        if (metadata.runtimePreserveProvider === false) delete launchInfo.runtimeAccountRevision
      })
      spyOn(conversationService, 'getSessionRuntimeSelection').mockImplementation(() => running ? paid : undefined)
      const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
      const peer: SessionConnection = { ...ws, data: { ...ws.data }, send: () => 1 }
      handleWebSocket.open(ws)
      handleWebSocket.open(peer)
      if (origin === 'deferred') __markActiveTurnForTests(sessionId)
      if (!restore) handleWebSocket.message(ws, JSON.stringify({
        type: 'set_runtime_config', ...free, ...(origin === 'rejected' && { modelId: 'retired' }),
      }))
      if (origin !== 'queued' && origin !== 'restoring') {
        await migrationMaintenance.drain()
        await flushMicrotasks()
        if (origin === 'deferred') {
          expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
          __settleActiveTurnForTests(sessionId, { type: 'result', subtype: 'success' })
        } else if (origin === 'rejected') {
          expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
        } else {
          expect(sent).toContainEqual(expect.objectContaining({ type: 'runtime_config_applied', ...free }))
        }
      }
      handleWebSocket.message(peer, JSON.stringify({ type: 'set_runtime_config', ...paid }))
      if (origin !== 'queued') {
        await migrationMaintenance.drain()
        handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
        await flushMicrotasks()
      }
      handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'private', clientMessageId: 'draft' }))
      await migrationMaintenance.drain()
      expect(sent).toContainEqual(expect.objectContaining({ type: 'runtime_config_applied', ...paid }))
      expect(sent.some(frame => 'runtimeRequestId' in frame)).toBe(false)
      expect(send).not.toHaveBeenCalled()
      expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
      expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft', retryable: true }))
      handleWebSocket.message(peer, JSON.stringify({ type: 'user_message', content: 'paid explicitly' }))
      await migrationMaintenance.drain()
      expect(send.mock.calls.map(call => call[1])).toEqual(['paid explicitly'])
    },
  )

  it('allows the original socket to submit an unnumbered account choice and body together', async () => {
    running = false
    const { provider } = useAccountProvider({
      kind: 'echoflow-main-free', accountId: 'owner', tokenId: '9', tokenName: 'app', freeModels: ['free'],
    })
    const choice = { providerId: provider.id, modelId: 'free' }
    spyOn(conversationService, 'getSessionRuntimeSelection').mockImplementation(() => running ? choice : undefined)
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_runtime_config', ...choice }))
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'first' }))
    await migrationMaintenance.drain()
    expect(send.mock.calls.map(call => call[1])).toEqual(['first'])
    expect(sent).toContainEqual({ type: 'runtime_config_applied', ...choice, configVersion: 1 })
  })

  it.each(['CLI change', 'rejected selection'] as const)(
    'keeps a legacy single connection usable after a %s', async action => {
      running = false
      const { provider } = useAccountProvider({
        kind: 'echoflow-main-free', accountId: 'owner', tokenId: '9', tokenName: 'app', freeModels: ['free'],
      })
      const choice = { providerId: provider.id, modelId: 'free' }
      const config = { type: 'set_runtime_config', ...choice }
      spyOn(conversationService, 'getSessionRuntimeSelection').mockImplementation(() => running ? choice : undefined)
      const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
      handleWebSocket.open(ws)
      if (action === 'CLI change') {
        handleWebSocket.message(ws, JSON.stringify(config))
        await migrationMaintenance.drain()
        handleWebSocket.message(ws, JSON.stringify({ type: 'set_cli_runtime', cliRuntimeId: 'installed' }))
        await migrationMaintenance.drain()
        expect(launchInfo.cliRuntimeId).toBe('installed')
      } else {
        handleWebSocket.message(ws, JSON.stringify({ ...config, modelId: 'retired' }))
        await migrationMaintenance.drain()
        expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
        handleWebSocket.message(ws, JSON.stringify(config))
      }
      handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'fresh' }))
      await migrationMaintenance.drain()
      expect(send.mock.calls.map(call => call[1])).toEqual(['fresh'])
      expect(conversationService.startSession).toHaveBeenCalledWith(
        sessionId, root, expect.any(String), expect.objectContaining({ providerId: provider.id, model: 'free' }))
    },
  )

  it('issues a receipt only on the requesting socket and refuses a copied or superseded receipt', async () => {
    const { provider } = useAccountProvider({
      kind: 'echoflow-main-free', accountId: 'owner', tokenId: '1', tokenName: 'app', freeModels: ['free', 'alternate'],
    })
    const first = { providerId: provider.id, modelId: 'free' }
    const actual = spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue(first)
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    const otherFrames: Record<string, unknown>[] = []
    const other: SessionConnection = {
      ...ws, data: { ...ws.data }, send: raw => otherFrames.push(JSON.parse(String(raw))),
    }
    handleWebSocket.open(ws)
    handleWebSocket.open(other)
    const config = { type: 'set_runtime_config', ...first, preserveProvider: true, runtimeRequestId: 'first' }
    handleWebSocket.message(ws, JSON.stringify(config))
    await migrationMaintenance.drain()
    expect(sent).toContainEqual(expect.objectContaining({ type: 'runtime_config_applied', ...first, runtimeRequestId: 'first' }))
    expect(otherFrames).toContainEqual({ type: 'runtime_config_applied', ...first, configVersion: 1 })
    expect(otherFrames.some(frame => 'runtimeRequestId' in frame)).toBe(false)
    const input = { type: 'user_message', content: 'private', runtimeRequestId: 'first', clientMessageId: 'draft' }
    handleWebSocket.message(other, JSON.stringify(input))
    await migrationMaintenance.drain()
    expect(send).not.toHaveBeenCalled()
    expect(otherFrames).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft', retryable: true }))
    actual.mockReturnValue({ ...first, modelId: 'alternate' })
    handleWebSocket.message(other, JSON.stringify({ ...config, modelId: 'alternate', runtimeRequestId: 'second' }))
    await migrationMaintenance.drain()
    handleWebSocket.message(ws, JSON.stringify(input))
    // An older client may correlate the ACK but omit the ID on the message.
    handleWebSocket.message(ws, JSON.stringify({ ...input, runtimeRequestId: undefined, clientMessageId: 'legacy-draft' }))
    await migrationMaintenance.drain()
    expect(send).not.toHaveBeenCalled()
    expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft', retryable: true }))
    expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'legacy-draft', retryable: true }))
    handleWebSocket.message(other, JSON.stringify({ ...input, runtimeRequestId: 'second', content: 'fresh', clientMessageId: 'fresh' }))
    await migrationMaintenance.drain()
    expect(send.mock.calls.map(call => call[1])).toEqual(['fresh'])
  })

  it('keeps a cold protected account from becoming an ordinary provider under the same ID', async () => {
    running = false
    Object.assign(launchInfo, {
      runtimeProviderId: 'provider-b', runtimeModelId: 'deepseek-v4-flash', runtimePreserveProvider: true,
    })
    handleWebSocket.open(ws)
    await flushMicrotasks()
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
    await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ statusCode: 409 })
    expect(ProviderService.prototype.getManagedSettings).not.toHaveBeenCalled()
  })

  it('refuses a protected replay after the same ID became ordinary, even following an earlier rejection', async () => {
    const { provider, list } = useAccountProvider({
      kind: 'echoflow-main-free', tokenId: '9', tokenName: 'fixture', freeModels: ['deepseek-v4-flash'],
    })
    const selection = { providerId: provider.id, modelId: 'deepseek-v4-flash' }
    spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue(selection)
    handleWebSocket.open(ws)
    const select = JSON.stringify({ type: 'set_runtime_config', ...selection, preserveProvider: true, runtimeRequestId: 'choice' })
    handleWebSocket.message(ws, select)
    await migrationMaintenance.drain()
    expect(sent).toContainEqual(expect.objectContaining({ type: 'runtime_config_applied', runtimeRequestId: 'choice' }))
    sent.length = 0
    list.mockResolvedValue({ providers, activeId: 'provider-a', providerOrder: [] })
    handleWebSocket.message(ws, select)
    handleWebSocket.message(ws, select)
    await migrationMaintenance.drain()
    expect(sent.filter(frame => frame.code === 'RUNTIME_CONFIG_INVALID')).toHaveLength(2)
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
    expect(conversationService.startSession).toHaveBeenCalledTimes(1)
  })

  it.each(['rejected change', 'metadata failure'] as const)(
    'does not release a deferred receipt after a %s', async failure => {
      const { provider } = useAccountProvider({
        kind: 'echoflow-main-free', tokenId: '9', tokenName: 'fixture', freeModels: ['free'],
      })
      const selection = { providerId: provider.id, modelId: 'free' }
      const started = deferred()
      spyOn(conversationService, 'sendMessage').mockImplementation(async (_id, _content, _files, options) => {
        options?.onCommitted?.()
        started.resolve()
        return true
      })
      handleWebSocket.open(ws)
      handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'current turn' }))
      await started.promise
      await flushMicrotasks()
      if (failure === 'metadata failure') spyOn(sessionService, 'appendSessionMetadata').mockRejectedValueOnce(new Error('write failed'))
      const config = { type: 'set_runtime_config', ...selection, preserveProvider: true, runtimeRequestId: 'superseded' }
      handleWebSocket.message(ws, JSON.stringify(config))
      if (failure === 'rejected change') {
        handleWebSocket.message(ws, JSON.stringify({ ...config, effortLevel: 'invalid', runtimeRequestId: 'invalid' }))
      }
      await drainTransitions()
      expect(sent).toContainEqual(expect.objectContaining({
        code: 'RUNTIME_CONFIG_INVALID', runtimeRequestId: failure === 'metadata failure' ? 'superseded' : 'invalid',
      }))
      spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue(selection)
      emit({ type: 'result', subtype: 'success', is_error: false, result: 'Done' })
      await drainTransitions()
      expect(conversationService.startSession).not.toHaveBeenCalled()
      expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
      handleWebSocket.message(ws, JSON.stringify({ ...config, runtimeRequestId: 'retry' }))
      await migrationMaintenance.drain()
      expect(sent.filter(frame => frame.type === 'runtime_config_applied')).toMatchObject([
        { ...selection, runtimeRequestId: 'retry' },
      ])
    },
  )

  it.each([
    [true, false], [false, false], [true, true], [false, true],
  ] as const)('acknowledges only the latest deferred protected request (live %s, result during replay %s)', async (live, duringReplay) => {
    const { provider } = useAccountProvider({
      kind: 'echoflow-main-free', tokenId: '9', tokenName: 'fixture', freeModels: ['free'],
    })
    const selection = { providerId: provider.id, modelId: 'free' }
    const started = deferred()
    spyOn(conversationService, 'sendMessage').mockImplementation(async (_id, _content, _files, options) => {
      options?.onCommitted?.()
      started.resolve()
      return true
    })
    spyOn(conversationService, 'startSession').mockImplementation(async () => {
      running = true
      spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue(selection)
    })
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'previous' }))
    await started.promise
    await flushMicrotasks()
    const config = { type: 'set_runtime_config', ...selection, preserveProvider: true }
    handleWebSocket.message(ws, JSON.stringify({ ...config, runtimeRequestId: 'obsolete' }))
    await drainTransitions()
    handleWebSocket.message(ws, JSON.stringify({ ...config, runtimeRequestId: 'latest' }))
    if (!duringReplay) await drainTransitions()
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
    running = live
    emit({ type: 'result', subtype: 'success', is_error: false, result: 'Done' })
    await drainTransitions()
    expect(sent.filter(frame => frame.type === 'runtime_config_applied')).toEqual([
      { type: 'runtime_config_applied', ...selection, configVersion: 1, runtimeRequestId: 'latest' },
    ])
    expect(sent).not.toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
  })

  it('only echoes valid short IDs on explicitly protected requests', async () => {
    running = false
    handleWebSocket.open(ws)
    const selection = { providerId: 'provider-a', modelId: 'deepseek-v4-pro' }
    const config = { type: 'set_runtime_config', ...selection }
    handleWebSocket.message(ws, JSON.stringify({ ...config, runtimeRequestId: 'ordinary' }))
    const invalid = ['', ' 1', 'line\nbreak', 'a'.repeat(129), 7, { id: 'nested' }]
    for (const runtimeRequestId of invalid) {
      handleWebSocket.message(ws, JSON.stringify({ ...config, preserveProvider: true, runtimeRequestId }))
    }
    await migrationMaintenance.drain()
    const applied = { type: 'runtime_config_applied', ...selection }
    expect(sent.filter(frame => frame.type === applied.type)).toEqual([
      { ...applied, configVersion: 1 }, ...invalid.map(() => ({ ...applied, configVersion: 2 })),
    ])
    // Requesting an exact ordinary route must not turn the saved record into an account.
    expect(launchInfo.runtimePreserveProvider).not.toBe(true)
    __resetWebSocketHandlerStateForTests()
    expect(await getRuntimeSettings(sessionId)).toMatchObject({ providerId: selection.providerId, model: selection.modelId })
  })

  it('does not reuse the ID of a failed model restart in a later CLI-only acknowledgement', async () => {
    const { provider } = useAccountProvider({
      kind: 'echoflow-main-free', tokenId: '9', tokenName: 'fixture', freeModels: ['free'],
    })
    const selection = { providerId: provider.id, modelId: 'free' }
    spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue(selection)
    spyOn(conversationService, 'startSession').mockImplementationOnce(async () => {
      running = true
      throw new Error('Startup failed after registration')
    })
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'set_runtime_config', ...selection, preserveProvider: true, runtimeRequestId: 'failed-choice',
    }))
    await migrationMaintenance.drain()
    expect(sent).toContainEqual(expect.objectContaining({ code: 'CLI_RESTART_FAILED', runtimeRequestId: 'failed-choice' }))
    const failed = sent.length
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_cli_runtime', cliRuntimeId: 'installed' }))
    await migrationMaintenance.drain()
    expect(sent).toContainEqual(expect.objectContaining({ type: 'cli_runtime_applied', cliRuntimeId: 'installed' }))
    expect(sent.slice(failed)).not.toContainEqual(expect.objectContaining({ runtimeRequestId: 'failed-choice' }))
    expect(sent.filter(frame => frame.runtimeRequestId === 'failed-choice')).toHaveLength(1)
  })

  it('deduplicates an ordinary replay after clearing a protected choice', async () => {
    Object.assign(launchInfo, { runtimeProviderId: 'removed', runtimeModelId: 'first', runtimePreserveProvider: true })
    const selection = { providerId: 'provider-a', modelId: 'deepseek-v4-pro' }
    spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue(selection)
    handleWebSocket.open(ws)
    const change = JSON.stringify({ type: 'set_runtime_config', ...selection })
    handleWebSocket.message(ws, change)
    handleWebSocket.message(ws, change)
    await migrationMaintenance.drain()
    expect(launchInfo.runtimePreserveProvider).toBe(false)
    expect(sent.filter(frame => frame.type === 'runtime_config_applied')).toMatchObject([selection, selection])
    expect(conversationService.startSession).toHaveBeenCalledTimes(1)
  })

  it('confirms the first valid choice when an earlier placeholder prewarm fails', async () => {
    running = false
    launchInfo.transcriptMessageCount = 0
    const { provider } = useAccountProvider({
      kind: 'echoflow-main-free', tokenId: '9', tokenName: 'fixture', freeModels: ['free'],
    })
    const starting = deferred()
    const finish = deferred()
    spyOn(conversationService, 'startSession').mockImplementation(async () => {
      starting.resolve()
      await finish.promise
      throw new Error('Previous prewarm failed')
    })
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'prewarm_session' }))
    await starting.promise
    const selection = { providerId: provider.id, modelId: 'free' }
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_runtime_config', ...selection, preserveProvider: true }))
    await flushMicrotasks()
    finish.resolve()
    await migrationMaintenance.drain()
    expect(sent.filter(frame => frame.type === 'runtime_config_applied')).toMatchObject([selection])
    expect(await getRuntimeSettings(sessionId)).toMatchObject({ providerId: provider.id, model: 'free' })
  })

  it('resolves a provider-only record from its own mapped main model on reconnect and launch', async () => {
    running = false
    launchInfo.runtimeProviderId = 'provider-b'
    launchInfo.cliRuntimeId = 'installed'
    launchInfo.permissionMode = 'plan'
    const provider = {
      ...providers[1]!,
      model1mSupport: { main: true, fable: false, haiku: false, sonnet: false, opus: false },
    }
    spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({
      providers: [providers[0]!, provider], activeId: 'provider-a', providerOrder: ['provider-a', provider.id],
    })
    handleWebSocket.open(ws)
    await flushMicrotasks()
    expect(sent).toContainEqual(expect.objectContaining({
      type: 'runtime_config_applied', providerId: provider.id, modelId: 'deepseek-v4-flash[1m]',
    }))
    expect(await getRuntimeSettings(sessionId)).toMatchObject({
      providerId: provider.id, model: 'deepseek-v4-flash[1m]', cliRuntimeId: 'installed', permissionMode: 'plan',
    })
    expect(ProviderService.prototype.getManagedSettings).not.toHaveBeenCalled()
    expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
  })

  it('accepts an explicit choice of the inferred account model and verifies the cold binding again on sync', async () => {
    running = false
    const { provider } = useAccountProvider({
      kind: 'echoflow-main-free', tokenId: 'fixture', tokenName: 'fixture', freeModels: ['deepseek-v4-flash'],
    })
    const selection = { providerId: provider.id, modelId: provider.models.main }
    launchInfo.runtimeProviderId = provider.id
    for (let read = 0; read < 2; read++) {
      expect(await getRuntimeSettings(sessionId)).toMatchObject({ providerId: provider.id, model: selection.modelId })
    }
    handleWebSocket.open(ws)
    await flushMicrotasks()
    expect(sent).toContainEqual(expect.objectContaining({ type: 'runtime_config_applied', ...selection }))
    sent.length = 0
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_runtime_config', ...selection, preserveProvider: true }))
    await migrationMaintenance.drain()
    expect(launchInfo.runtimeModelId).toBe(selection.modelId)
    expect(sent).toContainEqual(expect.objectContaining({ type: 'runtime_config_applied', ...selection }))
    sent.length = 0
    launchInfo.runtimeModelId = 'older-model'
    handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
    await flushMicrotasks()
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
    expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
    await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ statusCode: 409 })
  })

  it('does not confirm a different model if the saved record still has only the provider ID', async () => {
    running = false
    const { provider } = useAccountProvider({
      kind: 'echoflow-main-free', tokenId: '9', tokenName: 'fixture', freeModels: ['deepseek-v4-flash', 'other'],
    })
    launchInfo.runtimeProviderId = provider.id
    spyOn(sessionService, 'appendSessionMetadata').mockResolvedValue()
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'set_runtime_config', providerId: provider.id, modelId: 'other', preserveProvider: true,
    }))
    await migrationMaintenance.drain()
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
    expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
  })

  it.each([undefined, 'retired-model'])('blocks a provider whose saved model is outside the account catalog (%s)', async model => {
    running = false
    const { provider } = useAccountProvider({
      kind: 'echoflowsihub-app-oauth', subject: 'fixture', bindingId: 'binding',
      models: [{ id: 'available-model', protocol: 'openai_responses' }],
    })
    launchInfo.runtimeProviderId = provider.id
    launchInfo.runtimeModelId = model
    handleWebSocket.open(ws)
    await flushMicrotasks()
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
    await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ statusCode: 409 })
    expect(ProviderService.prototype.getManagedSettings).not.toHaveBeenCalled()

    const select = { type: 'set_runtime_config', providerId: provider.id, preserveProvider: true }
    handleWebSocket.message(ws, JSON.stringify({ ...select, modelId: 'available-model[1m]' }))
    await migrationMaintenance.drain()
    expect(sent).toContainEqual(expect.objectContaining({ type: 'error', code: 'RUNTIME_CONFIG_INVALID' }))
    expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
    handleWebSocket.message(ws, JSON.stringify({ ...select, modelId: 'available-model' }))
    await migrationMaintenance.drain()
    expect(sent.filter(frame => frame.type === 'runtime_config_applied')).toMatchObject([
      { providerId: provider.id, modelId: 'available-model' },
    ])
    expect(await getRuntimeSettings(sessionId)).toMatchObject({ providerId: provider.id, model: 'available-model' })
  })

  it.each(['provider', 'model', 'no selection'] as const)('requires the restarted CLI to confirm both IDs before accepting input (%s)', async mismatch => {
    const modelId = 'account-model'
    const { provider } = useAccountProvider({
      kind: 'echoflow-main-free', tokenId: 'fixture', tokenName: 'fixture', freeModels: [modelId, 'old-model'],
    })
    const selection = { providerId: provider.id, modelId }
    const actual = spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue(
      mismatch === 'no selection' ? undefined : {
        providerId: mismatch === 'provider' ? 'provider-a' : provider.id,
        modelId: mismatch === 'model' ? 'old-model' : modelId,
      },
    )
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    const choice = JSON.stringify({ type: 'set_runtime_config', ...selection, preserveProvider: true })
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, choice)
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'blocked', clientMessageId: 'draft' }))
    await migrationMaintenance.drain()
    handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
    await flushMicrotasks()
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
    expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
    expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', retryable: true, clientMessageId: 'draft' }))
    expect(send).not.toHaveBeenCalled()
    await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ statusCode: 409 })

    const reconnect: Record<string, unknown>[] = []
    handleWebSocket.open({ ...ws, data: { ...ws.data }, send: raw => reconnect.push(JSON.parse(String(raw))) })
    await flushMicrotasks()
    expect(reconnect).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
    expect(reconnect).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))

    actual.mockReturnValue(selection)
    handleWebSocket.message(ws, choice)
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'fresh' }))
    await migrationMaintenance.drain()
    expect(sent.filter(frame => frame.type === 'runtime_config_applied')).toMatchObject([selection])
    expect(send.mock.calls.map(call => call[1])).toEqual(['fresh'])
  })

  it.each(['old model', 'retired model', 'replaced source', 'missing index'] as const)(
    'rechecks a warm account selection before sync and dispatch (%s)', async failure => {
      const modelId = 'off-slot'
      const { provider, list } = useAccountProvider({
        kind: 'echoflowsihub-app-oauth', subject: 'fixture', bindingId: 'fixture',
        models: [{ id: modelId, protocol: 'anthropic_messages' }],
      })
      const live = { providerId: provider.id, modelId }
      const actual = spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue(live)
      const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
      handleWebSocket.open(ws)
      handleWebSocket.message(ws, JSON.stringify({ type: 'set_runtime_config', ...live, preserveProvider: true }))
      await migrationMaintenance.drain()
      expect(sent).toContainEqual(expect.objectContaining({ type: 'runtime_config_applied', ...live }))
      sent.length = 0
      if (failure === 'old model') actual.mockReturnValue({ ...live, modelId: 'old' })
      if (failure === 'retired model') {
        provider.credentialSource = {
          kind: 'echoflowsihub-app-oauth', subject: 'fixture', bindingId: 'fixture',
          models: [{ id: 'other', protocol: 'anthropic_messages' }],
        }
      }
      if (failure === 'replaced source') list.mockResolvedValue({ providers, activeId: 'provider-a', providerOrder: [] })
      if (failure === 'missing index') list.mockRejectedValue(new Error('Unavailable provider list'))
      handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
      await flushMicrotasks()
      handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'blocked', clientMessageId: 'draft' }))
      await migrationMaintenance.drain()
      expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
      expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft', retryable: true }))
      expect(send).not.toHaveBeenCalled()
      expect(getSessionTurnState(sessionId)).toBe('idle')
    },
  )

  it.each(['subject', 'bindingId', 'grantId', 'accountId', 'tokenId', 'keyRevision', 'token account', 'endpoint'] as const)(
    'fences the old process when an account changes %s under the same provider and model', async key => {
      const modelId = 'deepseek-v4-flash'
      const source: ProviderCredentialSource = key === 'subject' || key === 'bindingId' || key === 'grantId'
        ? { kind: 'echoflowsihub-app-oauth', subject: 'owner-a', bindingId: 'binding-a',
            models: [{ id: modelId, protocol: 'anthropic_messages' }] }
        : key === 'token account' || key === 'endpoint'
          ? { kind: 'echoflow-token', endpoint: 'main', accountId: 'owner-a', tokenId: 'token-a', tokenName: 'fixture' }
          : { kind: 'echoflow-main-free', accountId: 'owner-a', tokenId: 'token-a', tokenName: 'fixture', freeModels: [modelId] }
      const { provider } = useAccountProvider(source)
      const selection = { providerId: provider.id, modelId }
      spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue(selection)
      const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
      handleWebSocket.open(ws)
      const choice = { type: 'set_runtime_config', ...selection, preserveProvider: true }
      handleWebSocket.message(ws, JSON.stringify({ ...choice, runtimeRequestId: 'first-account' }))
      await migrationMaintenance.drain()
      expect(sent.filter(frame => frame.type === 'runtime_config_applied')).toMatchObject([{ ...selection, runtimeRequestId: 'first-account' }])
      sent.length = 0
      const replacement = key === 'endpoint' ? 'dedicated' : crypto.randomUUID()
      provider.credentialSource = { ...source, [key === 'token account' ? 'accountId' : key]: replacement }
      handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'blocked', clientMessageId: 'draft' }))
      await migrationMaintenance.drain()
      handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
      await flushMicrotasks()
      expect(send).not.toHaveBeenCalled()
      expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
      expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft' }))
      expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
      await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ statusCode: 409 })
      handleWebSocket.message(ws, JSON.stringify({ ...choice, runtimeRequestId: 'new-account' }))
      handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'fresh' }))
      await migrationMaintenance.drain()
      expect(sent.filter(frame => frame.type === 'runtime_config_applied')).toMatchObject([{ ...selection, runtimeRequestId: 'new-account' }])
      expect(send.mock.calls.map(call => call[1])).toEqual(['fresh'])
      expect(conversationService.startSession).toHaveBeenCalledTimes(2)
      expect(conversationService.startSession).not.toHaveBeenCalledWith(
        sessionId, root, expect.any(String), expect.objectContaining({ runtimeRequestId: expect.anything() }),
      )
    },
  )

  it('does not substitute the default when the saved provider binding cannot be read', async () => {
    const error = new Error('Session metadata unavailable')
    spyOn(sessionService, 'getSessionLaunchInfo').mockRejectedValue(error)
    await expect(getRuntimeSettings(sessionId)).rejects.toBe(error)
    expect(ProviderService.prototype.getManagedSettings).not.toHaveBeenCalled()
  })

  it('checks the first active provider snapshot when the same account reauthorizes before reading its model', async () => {
    const source = {
      kind: 'echoflowsihub-app-oauth' as const, subject: 'owner', bindingId: 'binding', grantId: crypto.randomUUID(),
      models: [{ id: 'deepseek-v4-pro', protocol: 'anthropic_messages' as const }],
    }
    const { provider, list } = useAccountProvider(source)
    const initial = { providers: [provider], activeId: provider.id, providerOrder: [provider.id] }
    const replacement = { ...provider, credentialSource: { ...source, grantId: crypto.randomUUID() } }
    list.mockResolvedValueOnce(initial).mockResolvedValue({ ...initial, providers: [replacement] })
    spyOn(echoFlowSiHubOAuthService, 'requestBinding').mockResolvedValue(replacement.credentialSource)
    await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ code: 'grant_changed' })
    expect(conversationService.startSession).not.toHaveBeenCalled()
    await expect(getRuntimeSettings(sessionId)).resolves.toMatchObject({
      providerId: provider.id, model: source.models[0]!.id, runtimePreserveProvider: true,
    })
  })

  it.each(['changed', 'added', 'removed'] as const)('allows key rotation but refuses a %s SiHub grant on the same binding', async change => {
    const before = change === 'added' ? undefined : crypto.randomUUID()
    const after = change === 'removed' ? undefined : crypto.randomUUID()
    const modelId = 'grant-model'
    const source = {
      kind: 'echoflowsihub-app-oauth' as const, subject: 'owner', bindingId: 'binding', grantId: before,
      models: [{ id: modelId, protocol: 'anthropic_messages' as const }],
    }
    const { provider } = useAccountProvider(source)
    const selection = { providerId: provider.id, modelId }
    const choice = { type: 'set_runtime_config', ...selection, preserveProvider: true }
    const start = spyOn(conversationService, 'startSession').mockImplementation(async () => { running = true })
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue(selection)
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ ...choice, runtimeRequestId: 'before' }))
    await migrationMaintenance.drain()
    provider.apiKey = 'rotated-fixture'
    provider.credentialSource = { ...source }
    handleWebSocket.message(ws, JSON.stringify({ ...choice, runtimeRequestId: 'rotated' }))
    await migrationMaintenance.drain()
    expect(start).toHaveBeenCalledTimes(1)
    expect(sent.filter(frame => frame.type === 'runtime_config_applied')).toMatchObject([
      { ...selection, runtimeRequestId: 'before' }, { ...selection, runtimeRequestId: 'rotated' },
    ])
    const replacement = { ...source, grantId: after }
    provider.credentialSource = replacement
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'blocked', clientMessageId: 'draft' }))
    await migrationMaintenance.drain()
    expect(send).not.toHaveBeenCalled()
    expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
    expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft' }))
    handleWebSocket.message(ws, JSON.stringify({ ...choice, runtimeRequestId: 'reselected' }))
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'fresh' }))
    await migrationMaintenance.drain()
    expect(start).toHaveBeenCalledTimes(2)
    expect(sent.filter(frame => frame.type === 'runtime_config_applied').at(-1)).toMatchObject({
      ...selection, runtimeRequestId: 'reselected',
    })
    expect(send.mock.calls.map(call => call[1])).toEqual(['fresh'])
    const payloads = JSON.stringify([sent, launchInfo, start.mock.calls, send.mock.calls, await getRuntimeSettings(sessionId)])
    expect(payloads).not.toContain('grantId')
    for (const value of [before, after]) if (value) expect(payloads).not.toContain(value)
  })

  it.each([true, false])('remembers the live account in every reconnecting window (saved %s)', async saved => {
    const source = { kind: 'echoflow-token' as const, endpoint: 'main' as const, accountId: 'first', tokenId: '9', tokenName: 'fixture' }
    const { provider } = useAccountProvider(source)
    const selection = { providerId: provider.id, modelId: provider.models.main }
    if (saved) Object.assign(launchInfo, { runtimeProviderId: provider.id, runtimeModelId: selection.modelId })
    spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue(selection)
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    const other: Record<string, unknown>[] = []
    handleWebSocket.open(ws)
    handleWebSocket.open({ ...ws, data: { ...ws.data }, send: raw => other.push(JSON.parse(String(raw))) })
    await flushMicrotasks()
    for (const frames of [sent, other]) {
      expect(frames.filter(frame => frame.type === 'runtime_config_applied')).toMatchObject([selection])
    }
    provider.credentialSource = { ...source, accountId: 'second' }
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'blocked', clientMessageId: 'draft' }))
    await migrationMaintenance.drain()
    expect(send).not.toHaveBeenCalled()
    expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft' }))
  })

  it('rechecks the binding after an overlapping transition during the last provider read', async () => {
    const source = { kind: 'echoflow-main-free' as const, accountId: 'first', tokenId: '9', tokenName: 'fixture', freeModels: ['free'] }
    const { provider, list } = useAccountProvider(source)
    const selection = { providerId: provider.id, modelId: 'free' }
    spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue(selection)
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_runtime_config', ...selection, preserveProvider: true }))
    await migrationMaintenance.drain()
    const pending = deferred()
    const reading = deferred()
    list.mockImplementationOnce(async () => {
      void __enqueueRuntimeTransitionForTests(sessionId, pending.promise)
      reading.resolve()
      return { providers: [{ ...provider }], activeId: provider.id, providerOrder: [provider.id] }
    })
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'blocked', clientMessageId: 'draft' }))
    await reading.promise
    provider.credentialSource = { ...source, accountId: 'second' }
    pending.resolve()
    await migrationMaintenance.drain()
    expect(send).not.toHaveBeenCalled()
    expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft' }))
  })

  it.each(['model', 'grant'] as const)('checks the live %s at the final write after attachment preparation', async change => {
    const source = {
      kind: 'echoflowsihub-app-oauth' as const, subject: 'fixture', bindingId: 'binding', grantId: crypto.randomUUID(),
      models: [{ id: 'free', protocol: 'anthropic_messages' as const }],
    }
    const { provider } = useAccountProvider(source)
    const selection = { providerId: provider.id, modelId: 'free' }
    const live = spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue(selection)
    const committed = mock(() => {})
    spyOn(conversationService, 'sendMessage').mockImplementation(async (_id, _text, _files, options) => {
      if (change === 'model') live.mockReturnValue({ ...selection, modelId: 'other' })
      else provider.credentialSource = { ...source, grantId: crypto.randomUUID() }
      if (options?.beforeSend && !await options.beforeSend()) return false
      if (!options?.canSend?.()) return false
      committed()
      return true
    })
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_runtime_config', ...selection, preserveProvider: true }))
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'blocked', clientMessageId: 'draft' }))
    await migrationMaintenance.drain()
    expect(committed).not.toHaveBeenCalled()
    expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
    expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft', retryable: true }))
  })

  it('refuses a saved account Key with no usable value before acknowledging or starting its CLI', async () => {
    const { provider } = useAccountProvider({
      kind: 'echoflow-token', endpoint: 'main', tokenId: '9', tokenName: 'fixture', accountId: 'fixture-owner',
    })
    provider.apiKey = '  '
    const selection = { providerId: provider.id, modelId: provider.models.main }
    spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue(selection)
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'set_runtime_config', ...selection, preserveProvider: true,
      runtimeRequestId: 'empty', editRevision: providerEditRevision(provider),
    }))
    await migrationMaintenance.drain()
    expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
    expect(conversationService.startSession).not.toHaveBeenCalled()
    expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
  })

  it.each(['main', 'dedicated'] as const)(
    'rejects a same-ID %s key change during attachment preparation, then accepts only a fresh selection', async endpoint => {
      const { provider } = useAccountProvider({
        kind: 'echoflow-token', endpoint, tokenId: '9', tokenName: 'fixture',
        ...(endpoint === 'main' ? { accountId: 'fixture-owner' } : { personal: true }),
      })
      const selection = { providerId: provider.id, modelId: provider.models.main }
      const choice = { type: 'set_runtime_config', ...selection, preserveProvider: true }
      const initial = { ...choice, editRevision: providerEditRevision(provider), runtimeRequestId: 'initial' }
      spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue(selection)
      const committed = mock(() => {})
      spyOn(conversationService, 'sendMessage').mockImplementation(async (_id, _text, _files, options) => {
        provider.apiKey = 'replacement-key-fixture'
        if (!await options?.beforeSend?.() || !options?.canSend?.()) return false
        committed()
        return true
      })
      handleWebSocket.open(ws)
      handleWebSocket.message(ws, JSON.stringify(initial))
      await migrationMaintenance.drain()
      expect(sent).toContainEqual(expect.objectContaining({ type: 'runtime_config_applied', runtimeRequestId: 'initial' }))
      sent.length = 0
      const input = { type: 'user_message', content: 'hold', clientMessageId: 'draft', runtimeRequestId: 'initial' }
      handleWebSocket.message(ws, JSON.stringify(input))
      await migrationMaintenance.drain()
      expect(committed).not.toHaveBeenCalled()
      expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft', retryable: true }))
      handleWebSocket.message(ws, JSON.stringify(initial))
      await migrationMaintenance.drain()
      expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
      const editRevision = providerEditRevision(provider)
      handleWebSocket.message(ws, JSON.stringify({ ...choice, editRevision, runtimeRequestId: 'reselected' }))
      await migrationMaintenance.drain()
      expect(sent.filter(frame => frame.type === 'runtime_config_applied')).toMatchObject([
        { ...selection, runtimeRequestId: 'reselected' },
      ])
      expect(conversationService.startSession).toHaveBeenCalledTimes(2)
      handleWebSocket.message(ws, JSON.stringify({ ...input, runtimeRequestId: 'reselected', clientMessageId: 'fresh' }))
      await migrationMaintenance.drain()
      expect(committed).toHaveBeenCalledTimes(1)
      const outgoing = JSON.stringify([sent, launchInfo, await getRuntimeSettings(sessionId)])
      for (const value of ['tokenId', 'accountId', 'editRevision', provider.apiKey, editRevision]) expect(outgoing).not.toContain(value)
    },
  )

  it('uses the running account when a CLI restart has no saved selection', async () => {
    const { provider } = useAccountProvider({
      kind: 'echoflow-token', tokenId: '9', tokenName: 'fixture', endpoint: 'main', accountId: 'owner',
    })
    const selection = { providerId: provider.id, modelId: provider.models.main, effortLevel: 'high' }
    spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue(selection)
    expect(await getRuntimeSettings(sessionId)).toMatchObject({
      providerId: provider.id, model: selection.modelId, effort: 'high', runtimePreserveProvider: true,
    })
    expect(ProviderService.prototype.getManagedSettings).not.toHaveBeenCalled()
  })

  it('checks the saved account after a CLI-only restart before releasing input', async () => {
    const source = { kind: 'echoflow-main-free' as const, tokenId: '9', tokenName: 'fixture', accountId: 'first', freeModels: ['free'] }
    const { provider } = useAccountProvider(source)
    Object.assign(launchInfo, { runtimeProviderId: provider.id, runtimeModelId: 'free', cliRuntimeId: 'bundled' })
    spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue({ providerId: provider.id, modelId: 'free' })
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    spyOn(conversationService, 'startSession').mockImplementation(async () => {
      running = true
      provider.credentialSource = { ...source, accountId: 'second' }
    })
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_cli_runtime', cliRuntimeId: 'installed' }))
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'blocked', clientMessageId: 'draft' }))
    await migrationMaintenance.drain()
    expect(conversationService.startSession).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
    expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
    expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft' }))
  })

  it('requires the current account model to match before approving an unchanged plan', async () => {
    const { provider } = useAccountProvider({
      kind: 'echoflow-main-free', tokenId: '9', tokenName: 'fixture', freeModels: ['free', 'other'],
    })
    const selection = { providerId: provider.id, modelId: 'free' }
    const live = spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue(selection)
    const approve = spyOn(conversationService, 'respondToPermission').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionToolName').mockReturnValue('ExitPlanMode')
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_runtime_config', ...selection, preserveProvider: true }))
    await migrationMaintenance.drain()
    live.mockReturnValue({ ...selection, modelId: 'other' })
    const decision = { type: 'permission_response', requestId: 'plan', allowed: true, runtimeOverride: selection }
    handleWebSocket.message(ws, JSON.stringify(decision))
    await migrationMaintenance.drain()
    expect(approve).not.toHaveBeenCalled()
    expect(sent).toContainEqual(expect.objectContaining({
      code: 'RUNTIME_CONFIG_INVALID', requestId: 'plan', approvalOutcome: 'rejected',
    }))
    live.mockReturnValue(selection)
    handleWebSocket.message(ws, JSON.stringify(decision))
    await migrationMaintenance.drain()
    expect(approve).toHaveBeenCalledTimes(1)
  })

  it('keeps a rejected protected model out of the default settings path', async () => {
    running = false
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'set_runtime_config', providerId: 'deleted', modelId: ' ', preserveProvider: true,
    }))
    await migrationMaintenance.drain()
    expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
    await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ statusCode: 409, code: 'RUNTIME_CONFIG_INVALID' })
    expect(ProviderService.prototype.getManagedSettings).not.toHaveBeenCalled()
  })

  it.each(['old model', 'no snapshot'] as const)('checks a warm account restored without a WS override (%s)', async state => {
    const { provider } = useAccountProvider({
      kind: 'echoflow-token', tokenId: 'fixture', tokenName: 'fixture', endpoint: 'main', accountId: 'fixture',
    })
    launchInfo.runtimeProviderId = provider.id
    launchInfo.runtimeModelId = provider.models.main
    spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue(state === 'no snapshot' ? undefined : {
      providerId: provider.id, modelId: provider.models.opus,
    })
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    handleWebSocket.open(ws)
    await flushMicrotasks()
    expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
    await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ statusCode: 409 })
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'blocked', clientMessageId: 'draft' }))
    await migrationMaintenance.drain()
    expect(send).not.toHaveBeenCalled()
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
    expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft' }))
  })

  it('rejects an unavailable default account model before starting the CLI', async () => {
    running = false
    const { provider, list } = useAccountProvider({
      kind: 'echoflow-main-free', tokenId: 'fixture', tokenName: 'fixture', freeModels: ['deepseek-v4-flash'],
    })
    list.mockResolvedValue({ providers: [provider], activeId: provider.id, providerOrder: [provider.id] })
    spyOn(ProviderService.prototype, 'getManagedSettings').mockResolvedValue({ model: 'retired' })
    await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ statusCode: 409 })
    expect(ProviderService.prototype.getManagedSettings).toHaveBeenCalled()
    expect(conversationService.startSession).not.toHaveBeenCalled()
  })

  it.each([true, false])('checks the account selected by default again after CLI startup (legacy %s)', async legacy => {
    running = false
    if (legacy) Object.assign(launchInfo, { runtimeProviderId: 'retired', runtimeModelId: 'legacy-model' })
    const source = { kind: 'echoflow-main-free' as const, tokenId: 'fixture', accountId: 'first',
      tokenName: 'fixture', freeModels: ['deepseek-v4-flash'] }
    const { provider, list } = useAccountProvider(source)
    const modelId = provider.models.main
    list.mockResolvedValue({ providers: [provider], activeId: provider.id, providerOrder: [provider.id] })
    spyOn(ProviderService.prototype, 'getManagedSettings').mockResolvedValue({ model: modelId })
    spyOn(conversationService, 'getSessionRuntimeSelection').mockImplementation(() =>
      running ? { providerId: provider.id, modelId } : undefined)
    const start = spyOn(conversationService, 'startSession').mockImplementation(async () => {
      running = true
      provider.credentialSource = { ...source, accountId: 'second' }
    })
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    handleWebSocket.open(ws)
    if (legacy) {
      // A deleted legacy route now needs an explicit choice before startup.
      await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ statusCode: 409 })
      expect(start).not.toHaveBeenCalled()
      handleWebSocket.message(ws, JSON.stringify({ type: 'set_runtime_config', providerId: provider.id, modelId }))
      await migrationMaintenance.drain()
      expect(sent).toContainEqual(expect.objectContaining({ type: 'runtime_config_applied', providerId: provider.id, modelId }))
    }
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'blocked', clientMessageId: 'draft' }))
    await migrationMaintenance.drain()
    expect(start.mock.calls[0]?.[3]).toMatchObject({
      providerId: provider.id, model: modelId, runtimePreserveProvider: true,
      runtimeAccountRevision: createHash('sha256').update(JSON.stringify([
        provider.id, source.kind, source.accountId, source.tokenId, undefined,
      ])).digest('hex'),
    })
    expect(send).not.toHaveBeenCalled()
    expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft' }))
  })

  it('revalidates the free catalog after the metadata write and before confirming a cold choice', async () => {
    running = false
    const modelId = 'free-model'
    const { provider } = useAccountProvider({
      kind: 'echoflow-main-free', tokenId: 'fixture', tokenName: 'fixture', freeModels: [modelId],
    })
    spyOn(sessionService, 'appendSessionMetadata').mockImplementation(async (_id, metadata) => {
      Object.assign(launchInfo, metadata)
      provider.credentialSource = {
        kind: 'echoflow-main-free', tokenId: 'fixture', tokenName: 'fixture', freeModels: ['changed'],
      }
    })
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'set_runtime_config', providerId: provider.id, modelId, preserveProvider: true,
    }))
    await migrationMaintenance.drain()
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
    expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
    await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ statusCode: 409 })
  })

  it('returns the draft for explicit reselection when a cold provider-only record is no longer resolvable', async () => {
    running = false
    handleWebSocket.open(ws)
    await flushMicrotasks()
    launchInfo.runtimeProviderId = 'deleted'
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'blocked', clientMessageId: 'draft' }))
    await migrationMaintenance.drain()
    expect(sent).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
    expect(sent).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft', retryable: true }))
    expect(conversationService.startSession).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(getSessionTurnState(sessionId)).toBe('idle')
  })

  it.each([
    'running', 'restart', 'replay', 'cold replay', 'legacy restore', 'during startup',
  ] as const)('refuses a deleted free provider with a different paid default (%s)', async path => {
    // Use the real provider index and transcript in this test's sandbox.
    mock.restore()
    await signInMainFixture('fixture')
    const service = new ProviderService()
    const modelId = 'free-model'
    const providerId = await service.configureEchoFlowMainFree({
      kind: 'echoflow-main-free', tokenId: '9', tokenName: 'fixture', freeModels: [modelId],
    }, modelId, new AbortController().signal, undefined)
    await service.addProvider({ ...providers[0]!, activateOnSave: true })
    const { sessionId } = await sessionService.createSession(root, undefined, 'plan')
    ws.data.sessionId = sessionId
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Fixture conversation')
    const start = spyOn(conversationService, 'startSession').mockResolvedValue()
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    const choice = JSON.stringify({ type: 'set_runtime_config', providerId, modelId })
    const binding = { runtimeProviderId: providerId, runtimeModelId: modelId, permissionMode: 'plan' }
    handleWebSocket.open(ws)
    if (path === 'legacy restore') {
      await sessionService.appendSessionMetadata(sessionId, { workDir: root, ...binding })
      expect(await getRuntimeSettings(sessionId)).toMatchObject({ providerId, model: modelId })
    } else {
      handleWebSocket.message(ws, choice)
      await migrationMaintenance.drain()
      expect(sent).toContainEqual(expect.objectContaining({ type: 'runtime_config_applied', providerId, modelId }))
    }
    expect(await sessionService.getSessionLaunchInfo(sessionId)).toMatchObject(binding)

    if (path === 'during startup') {
      start.mockImplementation(async () => { await service.deleteProvider(providerId) })
    } else {
      await service.deleteProvider(providerId)
    }
    sent.length = 0
    if (path === 'restart' || path === 'cold replay') {
      __resetWebSocketHandlerStateForTests()
      handleWebSocket.open(ws)
    }
    if (path === 'running') {
      spyOn(conversationService, 'hasSession').mockReturnValue(true)
      spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue({ providerId, modelId })
      handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
    } else if (path === 'replay' || path === 'cold replay') {
      handleWebSocket.message(ws, choice)
    }
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'blocked', clientMessageId: 'draft' }))
    await migrationMaintenance.drain()
    expect(send).not.toHaveBeenCalled()
    if (path === 'during startup') {
      expect(start.mock.calls.map(call => call[3]?.providerId)).toEqual([providerId])
    } else {
      expect(start).not.toHaveBeenCalled()
    }
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
    expect(sent).toContainEqual(expect.objectContaining({ type: 'error', clientMessageId: 'draft' }))
    expect(getSessionTurnState(sessionId)).toBe('idle')
    await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ statusCode: 409 })
    expect(await new SessionService().getSessionLaunchInfo(sessionId)).toMatchObject(binding)
  })

  it.each([
    ['deepseek-v4-pro', undefined],
    ['deepseek-v4-flash', 'deepseek-v4-pro'],
  ] as const)('inherits the provider default only when the managed environment agrees (%s)', async (envModel, expectedModel) => {
    spyOn(ProviderService.prototype, 'getManagedSettings').mockResolvedValue({
      model: 'deepseek-v4-pro', env: { ANTHROPIC_MODEL: envModel },
    })
    expect((await getRuntimeSettings(sessionId)).model).toBe(expectedModel)
  })

  it('keeps an explicit model context when its qualified name also matches the provider default', async () => {
    const main = 'vendor:tag:1m'
    const provider = { ...providers[0]!, models: { ...providers[0]!.models, main } }
    spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({
      providers: [provider], activeId: provider.id, providerOrder: [provider.id],
    })
    spyOn(ProviderService.prototype, 'getManagedSettings').mockResolvedValue({
      model: 'vendor:tag', modelContext: '1m', env: { ANTHROPIC_MODEL: main },
    })
    expect((await getRuntimeSettings(sessionId)).model).toBe(main)
  })

  it('inherits the mapped 1m default only when its managed environment includes the suffix', async () => {
    const provider = {
      ...providers[0]!,
      model1mSupport: { main: true, fable: false, haiku: false, sonnet: false, opus: false },
    }
    spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({
      providers: [provider], activeId: provider.id, providerOrder: [provider.id],
    })
    const model = provider.models.main
    const settings = spyOn(ProviderService.prototype, 'getManagedSettings')
    settings.mockResolvedValue({ model, env: { ANTHROPIC_MODEL: model } })
    expect((await getRuntimeSettings(sessionId)).model).toBe(model)
    settings.mockResolvedValue({ model, env: { ANTHROPIC_MODEL: model + '[1m]' } })
    expect((await getRuntimeSettings(sessionId)).model).toBeUndefined()
  })

  it('blocks input after an accepted installed CLI restart fails and recovers only with fresh input after a valid selection', async () => {
    launchInfo.cliRuntimeId = 'bundled'
    const accepted = deferred()
    const finishSend = deferred()
    const freshSend = deferred()
    const sendMessage = spyOn(conversationService, 'sendMessage').mockImplementation(async (_id, content, _attachments, options) => {
      expect(options?.canSend?.()).toBe(true)
      options?.onCommitted?.()
      lifecycle.push(`send:${content}`)
      if (content === 'Accepted work') {
        accepted.resolve()
        await finishSend.promise
      } else freshSend.resolve()
      return true
    })
    const startSession = spyOn(conversationService, 'startSession').mockImplementation(async (_id, _workDir, _sdkUrl, options) => {
      lifecycle.push('start')
      if (options?.cliRuntimeId === 'installed') throw new Error('Fixture installed CLI startup failed')
      running = true
    })

    const requesterFrames: Record<string, unknown>[] = []
    const requester: SessionConnection = {
      ...ws,
      send: mock(payload => { requesterFrames.push(JSON.parse(String(payload))); return 1 }),
    }
    handleWebSocket.open(ws)
    handleWebSocket.open(requester)
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Accepted work' }))
    await accepted.promise
    handleWebSocket.message(requester, JSON.stringify({ type: 'set_cli_runtime', cliRuntimeId: 'installed' }))
    await drainTransitions()
    expect(getSessionTurnState(sessionId)).toBe('running')
    expect(startSession).not.toHaveBeenCalled()
    expect(conversationService.stopSession).not.toHaveBeenCalled()
    expect(await getRuntimeSettings(sessionId)).toMatchObject({ cliRuntimeId: 'installed' })

    finishSend.resolve()
    await flushMicrotasks()
    emit({ type: 'result', subtype: 'success', is_error: false, result: 'Accepted work completed' })
    await drainTransitions()
    expect(startSession).toHaveBeenCalledTimes(1)
    expect(startSession).toHaveBeenLastCalledWith(
      sessionId, root, expect.stringContaining(`/sdk/${sessionId}`),
      expect.objectContaining({ cliRuntimeId: 'installed', providerId: 'provider-a', model: 'deepseek-v4-pro' }),
    )
    expect(requesterFrames).toContainEqual(expect.objectContaining({ type: 'error', code: 'CLI_RESTART_FAILED' }))
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'error', code: 'CLI_RESTART_FAILED' }))
    expect(requesterFrames).not.toContainEqual(expect.objectContaining({ type: 'error', code: 'CLI_RUNTIME_INVALID' }))
    expect(launchInfo.cliRuntimeId).toBe('bundled')
    expect(await getRuntimeSettings(sessionId)).toMatchObject({ cliRuntimeId: 'installed' })

    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Blocked input' }))
    await flushMicrotasks()
    expect(sent).toContainEqual(expect.objectContaining({
      type: 'error', code: 'USER_TURN_FAILED', retryable: true,
      message: expect.stringContaining('Select a valid CLI runtime'),
    }))
    expect(sendMessage.mock.calls.map(call => call[1])).toEqual(['Accepted work'])
    expect(startSession).toHaveBeenCalledTimes(1)
    expect(getSessionTurnState(sessionId)).toBe('idle')

    handleWebSocket.message(ws, JSON.stringify({ type: 'set_cli_runtime', cliRuntimeId: 'bundled' }))
    await drainTransitions()
    expect(await getRuntimeSettings(sessionId)).toMatchObject({ cliRuntimeId: 'bundled' })
    expect(sendMessage.mock.calls.map(call => call[1])).toEqual(['Accepted work'])
    sent.length = 0
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Fresh input' }))
    await freshSend.promise
    await flushMicrotasks()
    expect(startSession).toHaveBeenCalledTimes(2)
    expect(startSession).toHaveBeenLastCalledWith(
      sessionId, root, expect.stringContaining(`/sdk/${sessionId}`),
      expect.objectContaining({ cliRuntimeId: 'bundled', providerId: 'provider-a', model: 'deepseek-v4-pro' }),
    )
    expect(sendMessage.mock.calls.map(call => call[1])).toEqual(['Accepted work', 'Fresh input'])
    expect(lifecycle).toEqual(['send:Accepted work', 'stop', 'start', 'start', 'send:Fresh input'])
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'error' }))
  })

  it('blocks input after an unavailable CLI selection until a valid selection and fresh input', async () => {
    launchInfo.cliRuntimeId = 'bundled'
    await rm(join(root, 'installed-claude'))
    const delivered = deferred()
    const sendMessage = spyOn(conversationService, 'sendMessage').mockImplementation(async (_id, _content, _attachments, options) => {
      options?.onCommitted?.()
      delivered.resolve()
      return true
    })
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_cli_runtime', cliRuntimeId: 'installed' }))
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Must not use the old CLI' }))
    await drainTransitions()
    await flushMicrotasks()

    expect(sent).toContainEqual(expect.objectContaining({ type: 'error', code: 'CLI_RUNTIME_INVALID' }))
    expect(sent).toContainEqual(expect.objectContaining({ type: 'error', code: 'USER_TURN_FAILED', retryable: true }))
    expect(sendMessage).not.toHaveBeenCalled()
    expect(conversationService.stopSession).not.toHaveBeenCalled()
    expect(conversationService.startSession).not.toHaveBeenCalled()
    expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
    expect(launchInfo.cliRuntimeId).toBe('bundled')

    handleWebSocket.message(ws, JSON.stringify({ type: 'set_cli_runtime', cliRuntimeId: 'bundled' }))
    await drainTransitions()
    expect(sendMessage).not.toHaveBeenCalled()
    sent.length = 0
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Fresh input' }))
    await delivered.promise
    await flushMicrotasks()
    expect(sendMessage.mock.calls.map(call => call[1])).toEqual(['Fresh input'])
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'error' }))
  })

  it('does not apply a deferred CLI choice superseded by an unavailable selection', async () => {
    launchInfo.cliRuntimeId = 'bundled'
    const delivered = deferred()
    const sendMessage = spyOn(conversationService, 'sendMessage').mockImplementation(async (_id, _content, _attachments, options) => {
      options?.onCommitted?.()
      delivered.resolve()
      return true
    })
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Accepted input' }))
    await delivered.promise
    await flushMicrotasks()
    expect(getSessionTurnState(sessionId)).toBe('running')

    handleWebSocket.message(ws, JSON.stringify({ type: 'set_cli_runtime', cliRuntimeId: 'installed' }))
    await drainTransitions()
    expect(await getRuntimeSettings(sessionId)).toMatchObject({ cliRuntimeId: 'installed' })
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_cli_runtime', cliRuntimeId: 'unavailable' }))
    await drainTransitions()
    expect(sent).toContainEqual(expect.objectContaining({ type: 'error', code: 'CLI_RUNTIME_INVALID' }))

    emit({ type: 'result', subtype: 'success', is_error: false, result: 'Done' })
    await drainTransitions()
    expect(conversationService.stopSession).not.toHaveBeenCalled()
    expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'cli_runtime_applied' }))

    sent.length = 0
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_runtime_config', providerId: 'provider-b', modelId: 'deepseek-v4-flash' }))
    await drainTransitions()
    expect(conversationService.startSession).toHaveBeenCalledWith(
      sessionId, root, expect.any(String),
      expect.objectContaining({ cliRuntimeId: 'bundled', providerId: 'provider-b' }),
    )
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Wait for a valid choice' }))
    await flushMicrotasks()
    expect(sent).toContainEqual(expect.objectContaining({ type: 'error', code: 'USER_TURN_FAILED', retryable: true }))
    expect(sendMessage.mock.calls.map(call => call[1])).toEqual(['Accepted input'])
    expect(launchInfo.cliRuntimeId).toBe('bundled')
  })

  it('preserves a rejected provider/model admission gate after a valid CLI selection', async () => {
    launchInfo = { ...launchInfo, cliRuntimeId: 'bundled' }
    const sendMessage = spyOn(conversationService, 'sendMessage').mockImplementation(async (_id, _content, _attachments, options) => {
      options?.onCommitted?.()
      return true
    })
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_runtime_config', providerId: 'provider-b', modelId: ' ' }))
    await drainTransitions()
    expect(sent).toContainEqual(expect.objectContaining({ type: 'error', code: 'RUNTIME_CONFIG_INVALID' }))
    expect(conversationService.startSession).not.toHaveBeenCalled()

    handleWebSocket.message(ws, JSON.stringify({ type: 'set_cli_runtime', cliRuntimeId: 'installed' }))
    await drainTransitions()
    expect(conversationService.startSession).toHaveBeenCalledTimes(1)
    expect(conversationService.startSession).toHaveBeenLastCalledWith(
      sessionId, root, expect.stringContaining(`/sdk/${sessionId}`),
      expect.objectContaining({ cliRuntimeId: 'installed', providerId: 'provider-a', model: 'deepseek-v4-pro' }),
    )
    expect(launchInfo.cliRuntimeId).toBe('installed')
    expect(await getRuntimeSettings(sessionId)).toMatchObject({ cliRuntimeId: 'installed', providerId: 'provider-a', model: 'deepseek-v4-pro' })
    sent.length = 0
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Must choose a valid model first' }))
    await flushMicrotasks()
    expect(sendMessage).not.toHaveBeenCalled()
    expect(conversationService.startSession).toHaveBeenCalledTimes(1)
    expect(sent).toContainEqual(expect.objectContaining({
      type: 'error', code: 'USER_TURN_FAILED', retryable: true,
      message: expect.stringContaining('Select a valid model and reasoning effort'),
    }))
    expect(getSessionTurnState(sessionId)).toBe('idle')
  })

  it('defers a CLI switch while sendMessage is preparing input before commit and never replays that input', async () => {
    launchInfo = { ...launchInfo, cliRuntimeId: 'bundled' }
    const preparing = deferred()
    const allowCommit = deferred()
    const firstCommitted = deferred()
    const freshCommitted = deferred()
    const committedInputs: string[] = []
    const sendMessage = spyOn(conversationService, 'sendMessage').mockImplementation(async (_id, content, _attachments, options) => {
      if (content === 'Preparing input') {
        preparing.resolve()
        // Production awaits content/credential preparation before its final ownership check and synchronous commit.
        await allowCommit.promise
      }
      if ((options?.canSend && !options.canSend()) || !running) return false
      committedInputs.push(content)
      lifecycle.push(`send:${content}`)
      options?.onCommitted?.()
      if (content === 'Preparing input') firstCommitted.resolve()
      else freshCommitted.resolve()
      return true
    })

    try {
      handleWebSocket.open(ws)
      handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Preparing input' }))
      await preparing.promise
      expect(sendMessage).toHaveBeenCalledTimes(1)
      expect(committedInputs).toEqual([])
      expect(sendMessage.mock.calls[0]?.[3]?.canSend?.()).toBe(true)
      expect(getSessionTurnState(sessionId)).toBe('running')

      handleWebSocket.message(ws, JSON.stringify({ type: 'set_cli_runtime', cliRuntimeId: 'installed' }))
      await drainTransitions()
      expect(conversationService.stopSession).not.toHaveBeenCalled()
      expect(conversationService.startSession).not.toHaveBeenCalled()
      expect(conversationService.sendInterrupt).not.toHaveBeenCalled()
      expect(committedInputs).toEqual([])
      expect(getSessionTurnState(sessionId)).toBe('running')
      expect(await getRuntimeSettings(sessionId)).toMatchObject({ cliRuntimeId: 'installed' })
      expect(launchInfo.cliRuntimeId).toBe('bundled')

      allowCommit.resolve()
      await firstCommitted.promise
      await flushMicrotasks()
      expect(committedInputs).toEqual(['Preparing input'])
      expect(getSessionTurnState(sessionId)).toBe('running')
      expect(conversationService.stopSession).not.toHaveBeenCalled()
      expect(conversationService.startSession).not.toHaveBeenCalled()

      emit({ type: 'result', subtype: 'success', is_error: false, result: 'Preparing input completed' })
      await drainTransitions()
      expect(getSessionTurnState(sessionId)).toBe('idle')
      expect(conversationService.stopSession).toHaveBeenCalledTimes(1)
      expect(conversationService.startSession).toHaveBeenCalledTimes(1)
      expect(conversationService.startSession).toHaveBeenLastCalledWith(
        sessionId, root, expect.stringContaining(`/sdk/${sessionId}`),
        expect.objectContaining({ cliRuntimeId: 'installed', providerId: 'provider-a', model: 'deepseek-v4-pro' }),
      )
      expect(launchInfo.cliRuntimeId).toBe('installed')
      expect(committedInputs).toEqual(['Preparing input'])

      handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Fresh input' }))
      await freshCommitted.promise
      await flushMicrotasks()
      expect(sendMessage.mock.calls.map(call => call[1])).toEqual(['Preparing input', 'Fresh input'])
      expect(committedInputs).toEqual(['Preparing input', 'Fresh input'])
      expect(conversationService.startSession).toHaveBeenCalledTimes(1)
      expect(conversationService.sendInterrupt).not.toHaveBeenCalled()
      expect(lifecycle).toEqual(['send:Preparing input', 'stop', 'start', 'send:Fresh input'])
      expect(sent).not.toContainEqual(expect.objectContaining({ type: 'error' }))
    } finally {
      allowCommit.resolve()
      await flushMicrotasks()
    }
  })
})
