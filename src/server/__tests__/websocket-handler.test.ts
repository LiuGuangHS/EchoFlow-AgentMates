import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import type { ServerWebSocket } from 'bun'
import { EventEmitter } from 'node:events'
import { PLAN_EXECUTION_CONTINUE_MESSAGE } from '../../constants/messages.js'
import type { ExpertiseSelection } from '../../shared/expertise.js'
import {
  __enqueueRuntimeTransitionForTests,
  __flushAntigravityConfigForTests,
  __markPrewarmPendingForTests,
  __markActiveTurnForTests,
  __settleActiveTurnForTests,
  __refreshDisconnectedTurnCleanupWatcherForTests,
  __registerPendingUserTurnForTests,
  __markPrewarmedForTests,
  __resetWebSocketHandlerStateForTests,
  __resolveRuntimeRestartWorkDirForTests,
  assertSessionCanDiscardPlaceholder,
  closeSessionConnection,
  drainSessionWritesForMigration,
  ensureCliSessionStartedForControl,
  getActiveSessionIds,
  getSessionTurnState,
  getRuntimeSettings,
  handleWebSocket,
  listMobileSessionActivity,
  stopSessionTurn,
  submitScheduledTaskTurn,
  __registerPendingSessionStartupForTests,
  translateCliMessage,
  withSessionRewind,
  type WebSocketData,
} from '../ws/handler.js'
import { dshBaselineCapabilities } from '../runtime/capabilitySnapshot.js'
import { createRuntimeHost, type RuntimeHost } from '../runtime/controlPlane.js'
import type { RuntimeConfiguration, RuntimeSession } from '../runtime/contract.js'
import {
  __resetDisconnectGraceMsForTests,
  __setDisconnectGraceMsForTests,
} from '../ws/disconnectGraceConfig.js'
import { conversationService, ConversationStartupError } from '../services/conversationService.js'
import * as questionDecision from '../services/autoQuestionDecisionService.js'
import { ApiError } from '../middleware/errorHandler.js'
import { migrationMaintenance } from '../migrationMaintenance.js'
import { computerUseApprovalService } from '../services/computerUseApprovalService.js'
import { sessionService } from '../services/sessionService.js'
import { observeSessionTurns, registerSessionTurnAdmissionGuard, type SessionTurnEvent } from '../services/sessionTurnEvents.js'
import * as titleService from '../services/titleService.js'
import { SettingsService } from '../services/settingsService.js'
import { ProviderService } from '../services/providerService.js'
import * as sideChatRegistry from '../services/sideChatRegistry.js'
import { activeBackgroundTaskIds } from '../ws/agentTaskState.js'
import * as teleportApi from '../../utils/teleport/api.js'
import { resetSettingsCache, setSessionSettingsCache } from '../../utils/settings/settingsCache.js'
import { clearGrokModelCatalogCache, getGrokModelCatalog } from '../../services/grokAuth/modelCatalog.js'
import { hahaGrokOAuthService } from '../services/hahaGrokOAuthService.js'
import { hahaOAuthService } from '../services/hahaOAuthService.js'
import { createResumableSocketHandler, parseResumeRequest } from '../ws/resumableStreams.js'
import { submitImPermissionDecision, syncImPermissionState } from '../../../adapters/common/permission-sync.js'
import { WsBridge } from '../../../adapters/common/ws-bridge.js'
import { notificationPermissionResponse } from '../../../mobile/src/core/chatActions.js'
import { ApprovalHandoff } from '../../../mobile/src/core/approvalHandoff.js'
import { chatReducer, createChatState, parseServerEvent } from '../../../mobile/src/core/chat.js'
import { SessionTransport, type SocketLike } from '../../../mobile/src/core/sessionTransport.js'
import { decisionResponse } from '../../../mobile/src/ui/approvalData.js'

// Spy on the callback overload used by the handler. The fixture returns numeric timer IDs.
function mockTimeout(schedule: (callback: () => void, delay?: number) => number) {
  const timers: { setTimeout(callback: () => void, delay?: number): number | ReturnType<typeof setTimeout> } = globalThis
  return spyOn(timers, 'setTimeout').mockImplementation(schedule)
}

function mockSessionOutput(canRegister = () => true) {
  let callback: Parameters<typeof conversationService.onOutput>[1] | null = null
  spyOn(conversationService, 'onOutput').mockImplementation((_sessionId, listener) => {
    if (canRegister()) callback = listener
  })
  return {
    get callback() {
      return callback
    },
    clear() {
      callback = null
    },
    emit(message: { type: string; [key: string]: unknown }) {
      if (!callback) throw new Error('Expected a registered session output callback')
      callback(message)
    },
  }
}

function makeClientSocket(sessionId: string, clientKind: 'full' | 'pet' = 'full') {
  const sent: string[] = []
  return {
    data: {
      sessionId,
      connectedAt: Date.now(),
      channel: 'client',
      clientKind,
      sdkToken: null,
      serverPort: 0,
      serverHost: '127.0.0.1',
    },
    send: mock((payload: string) => {
      sent.push(payload)
    }),
    close: mock(() => {}),
    sent,
  } as unknown as ServerWebSocket<WebSocketData> & { sent: string[] }
}

function makeSdkSocket(sessionId: string, sdkToken: string) {
  return {
    data: {
      sessionId,
      connectedAt: Date.now(),
      channel: 'sdk',
      sdkToken,
      serverPort: 0,
      serverHost: '127.0.0.1',
    },
    send: mock(() => {}),
    close: mock(() => {}),
  } as unknown as ServerWebSocket<WebSocketData>
}

function mockSavedDeepSeekProvider(): void {
  spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({
    activeId: 'deepseek',
    providerOrder: ['deepseek'],
    providers: [{
      id: 'deepseek',
      presetId: 'deepseek',
      name: 'Test DeepSeek provider',
      apiKey: 'test-deepseek-key',
      baseUrl: 'http://127.0.0.1:1/anthropic',
      apiFormat: 'anthropic',
      runtimeKind: 'anthropic_compatible',
      models: {
        main: 'deepseek-v4-pro',
        haiku: 'deepseek-v4-flash',
        sonnet: 'deepseek-v4-pro',
        opus: 'deepseek-v4-pro',
      },
    }],
  })
}

function mockMissingProvider(): void {
  spyOn(ProviderService.prototype, 'getProvider').mockImplementation(async id => {
    throw ApiError.notFound(`Provider not found: ${id}`)
  })
}

async function flushMicrotasks(count = 12): Promise<void> {
  for (let index = 0; index < count; index++) await Promise.resolve()
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

describe('WebSocket default provider selection', () => {
  afterEach(() => {
    __resetWebSocketHandlerStateForTests()
    mock.restore()
  })

  it('stops a default launch before dispatch when the model belongs to a different provider', async () => {
    const sessionId = crypto.randomUUID()
    const ws = makeClientSocket(sessionId)
    mockSavedDeepSeekProvider()
    spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue({})
    spyOn(SettingsService.prototype, 'getPermissionMode').mockResolvedValue('default')
    spyOn(ProviderService.prototype, 'getManagedSettings').mockImplementationOnce(async () => {
      spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({
        providers: [], activeId: 'openai-official', providerOrder: [],
      })
      return { model: 'new-provider-model' }
    })
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
    spyOn(sessionService, 'getSessionWorkDir').mockResolvedValue('/tmp')
    spyOn(conversationService, 'hasSession').mockReturnValue(false)
    const start = spyOn(conversationService, 'startSession').mockResolvedValue()
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)

    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'hello', clientMessageId: 'draft' }))
    await migrationMaintenance.drain()

    expect(start).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(ws.sent.map(raw => JSON.parse(raw)).filter(frame => frame.type === 'error')).toEqual([
      expect.objectContaining({ code: 'CLI_START_FAILED', clientMessageId: 'draft' }),
    ])
  })

  it('rechecks an official default while keeping the user model and permission fallback on a stable read', async () => {
    const official = { activeId: null, providers: [], providerOrder: [] }
    const providers = spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue(official)
    const managed = spyOn(ProviderService.prototype, 'getManagedSettings')
    spyOn(hahaOAuthService, 'ensureFreshTokens').mockResolvedValue(null)
    spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue({
      model: 'manual', modelContext: '1m', alwaysThinkingEnabled: false,
    })
    spyOn(SettingsService.prototype, 'getPermissionMode').mockRejectedValue(new Error('Permission unavailable'))

    expect(await getRuntimeSettings()).toMatchObject({
      providerId: null, model: 'manual:1m', thinking: 'disabled', permissionMode: undefined,
    })
    providers.mockResolvedValueOnce(official).mockResolvedValue({ ...official, activeId: 'openai-official' })
    await expect(getRuntimeSettings()).rejects.toMatchObject({ statusCode: 409 })
    expect(managed).not.toHaveBeenCalled()
  })

  it('guards automatic fallback with the stale provider observed during lookup', async () => {
    spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({
      providers: [], providerOrder: [], activeId: 'removed-provider',
    })
    const changed = Object.assign(new Error('Provider changed'), { statusCode: 409 })
    const activate = spyOn(ProviderService.prototype, 'activateOfficial').mockRejectedValue(changed)

    await expect(getRuntimeSettings()).rejects.toBe(changed)
    expect(activate).toHaveBeenCalledWith(undefined, undefined, 'removed-provider')
  })

  it.each([
    [{ modelId: 'deepseek-v4-pro[1m]' }, undefined],
    [{ modelId: 'other-model', preserveProvider: true }, undefined],
    [{ modelId: 'other-model', preserveProvider: true }, 'index'],
    [{ modelId: 'other-model', preserveProvider: true }, 'metadata'],
  ] as const)('blocks a deleted provider on reconnect until reselection (%j, failed read %s)', async (selection, failedRead) => {
    const sessionId = crypto.randomUUID()
    const ws = makeClientSocket(sessionId)
    const providerId = crypto.randomUUID()
    const workDir = process.env.TMPDIR || '/tmp'
    mockSavedDeepSeekProvider()
    mockMissingProvider()
    spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue({})
    spyOn(ProviderService.prototype, 'getManagedSettings').mockResolvedValue({ model: 'deepseek-v4-pro' })
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({
      filePath: `${workDir}/saved.jsonl`, projectDir: workDir, workDir,
      transcriptMessageCount: 1, customTitle: 'Saved', permissionMode: 'default',
    })
    spyOn(sessionService, 'getSessionWorkDir').mockResolvedValue(workDir)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Saved')
    const persist = spyOn(sessionService, 'appendSessionMetadata').mockResolvedValue()
    const start = spyOn(conversationService, 'startSession').mockResolvedValue()
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    const frames = () => ws.sent.map(raw => JSON.parse(raw))
    handleWebSocket.open(ws)
    if (failedRead === 'index') spyOn(ProviderService.prototype, 'listProviders').mockRejectedValueOnce(new Error('Index unavailable'))
    if (failedRead === 'metadata') spyOn(sessionService, 'getSessionLaunchInfo').mockRejectedValueOnce(new Error('Metadata unavailable'))
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_runtime_config', providerId, ...selection }))
    if (failedRead) await migrationMaintenance.drain()
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'queued', clientMessageId: 'draft' }))
    await migrationMaintenance.drain()
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_runtime_config', providerId, modelId: 'other-model' }))
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'retry' }))
    await migrationMaintenance.drain()

    expect(persist).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(frames()).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
    expect(frames()).toContainEqual(expect.objectContaining({ type: 'error', code: 'RUNTIME_CONFIG_INVALID' }))
    expect(frames()).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft', retryable: true }))
    await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ statusCode: 409 })

    handleWebSocket.message(ws, JSON.stringify({ type: 'set_runtime_config', providerId: 'deepseek', modelId: 'deepseek-v4-pro' }))
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'fresh' }))
    await migrationMaintenance.drain()
    expect(start).toHaveBeenCalledWith(sessionId, workDir, expect.any(String),
      expect.objectContaining({ providerId: 'deepseek', model: 'deepseek-v4-pro', permissionMode: 'default' }))
    expect(send.mock.calls.map(call => call[1])).toEqual(['fresh'])
  })

  it.each([null, undefined, '', 42])('rejects a protected selection with no usable provider ID (%s)', async providerId => {
    const ws = makeClientSocket(crypto.randomUUID())
    mockSavedDeepSeekProvider()
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    const persist = spyOn(sessionService, 'appendSessionMetadata').mockResolvedValue()
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue(process.env.TMPDIR || '/tmp')
    spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    spyOn(conversationService, 'startSession').mockResolvedValue()
    spyOn(hahaOAuthService, 'ensureFreshTokens').mockResolvedValue(null)
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'set_runtime_config', providerId, modelId: 'missing', preserveProvider: true,
    }))
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'blocked', clientMessageId: 'draft' }))
    await migrationMaintenance.drain()
    const frames = ws.sent.map(raw => JSON.parse(raw))
    expect(frames).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
    expect(frames).not.toContainEqual(expect.objectContaining({ type: 'runtime_config_applied' }))
    expect(frames).toContainEqual(expect.objectContaining({ code: 'USER_TURN_FAILED', clientMessageId: 'draft' }))
    expect(persist).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })
})

describe('WebSocket Grok catalog runtime selection', () => {
  afterEach(() => {
    __resetWebSocketHandlerStateForTests()
    clearGrokModelCatalogCache()
    mock.restore()
  })

  it('preserves a newly discovered model through WS selection and cold-cache session restoration', async () => {
    const sessionId = `grok-future-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const launchInfo = {
      filePath: '/tmp/grok-future.jsonl', projectDir: '/tmp', workDir: '/tmp',
      transcriptMessageCount: 0, customTitle: null,
      runtimeProviderId: 'grok-official', runtimeModelId: 'grok-4.7', effortLevel: 'high',
    }
    spyOn(sessionService, 'getSessionLaunchInfo').mockImplementation(async () => launchInfo)
    spyOn(sessionService, 'appendSessionMetadata').mockImplementation(async (_id, metadata) => { Object.assign(launchInfo, metadata) })
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue('/tmp')
    spyOn(conversationService, 'hasSession').mockReturnValue(false)
    spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({ providers: [], activeId: 'grok-official', providerOrder: [] })
    spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue({})
    spyOn(SettingsService.prototype, 'getPermissionMode').mockResolvedValue('default')
    const credentials = spyOn(hahaGrokOAuthService, 'ensureFreshTokens').mockResolvedValue({
      accessToken: 'desktop-grok-test-token', refreshToken: null, expiresAt: null, email: 'grok@example.test',
    })
    await getGrokModelCatalog({
      accessToken: 'desktop-grok-test-token', forceRefresh: true, throwOnError: true,
      fetchOverride: Object.assign(async () => Response.json({ models: [{
        id: 'grok-future-release', reasoningEffort: 'low', reasoningEfforts: ['low', 'xhigh'],
      }] }), { preconnect() {} }),
    })

    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'set_runtime_config', providerId: 'grok-official', modelId: 'grok-future-release', effortLevel: 'xhigh',
    }))
    for (let attempt = 0; attempt < 30 && !ws.sent.some(payload => JSON.parse(payload).type === 'runtime_config_applied'); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(ws.sent.map(payload => JSON.parse(payload))).toContainEqual(expect.objectContaining({
      type: 'runtime_config_applied', modelId: 'grok-future-release', effortLevel: 'xhigh',
    }))
    expect(launchInfo).toMatchObject({ runtimeModelId: 'grok-future-release', effortLevel: 'xhigh' })
    expect(await getRuntimeSettings(sessionId)).toMatchObject({ model: 'grok-future-release', effort: 'xhigh' })

    __resetWebSocketHandlerStateForTests()
    clearGrokModelCatalogCache()
    credentials.mockResolvedValue(null)
    expect(await getRuntimeSettings(sessionId)).toMatchObject({ model: 'grok-future-release', effort: 'xhigh' })
  })

  it('keeps a concrete uncatalogued ID and its legal effort on a cold WS selection', async () => {
    const sessionId = `grok-cold-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
    spyOn(sessionService, 'appendSessionMetadata').mockResolvedValue()
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue('/tmp')
    spyOn(conversationService, 'hasSession').mockReturnValue(false)
    spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({ providers: [], activeId: 'grok-official', providerOrder: [] })
    spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue({})
    spyOn(SettingsService.prototype, 'getPermissionMode').mockResolvedValue('default')
    spyOn(hahaGrokOAuthService, 'ensureFreshTokens').mockResolvedValue(null)
    clearGrokModelCatalogCache()
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'set_runtime_config', providerId: 'grok-official', modelId: 'grok-new-cold-model', effortLevel: 'max',
    }))
    for (let attempt = 0; attempt < 30 && !ws.sent.some(payload => JSON.parse(payload).type === 'runtime_config_applied'); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(ws.sent.map(payload => JSON.parse(payload))).toContainEqual(expect.objectContaining({
      type: 'runtime_config_applied', modelId: 'grok-new-cold-model', effortLevel: 'max',
    }))
    expect(await getRuntimeSettings(sessionId)).toMatchObject({ model: 'grok-new-cold-model', effort: 'max' })
  })
})

describe('translateCliMessage usage mapping', () => {
  afterEach(() => {
    __resetWebSocketHandlerStateForTests()
    mock.restore()
  })

  it('hides synthetic SDK replays while retaining their batch identity', () => {
    const id = crypto.randomUUID()
    const uuid = crypto.randomUUID()
    const replay = { type: 'user', uuid, isReplay: true, message: { role: 'user', content: 'Build finished' } }
    expect(translateCliMessage({ ...replay, isSynthetic: true }, id)).toEqual([])
    expect(translateCliMessage({ type: 'system', subtype: 'input_turn_start', message_uuids: [uuid] }, id))
      .toEqual([{ type: 'input_turn_start', messageUuids: [uuid] }])
    expect(translateCliMessage(replay, id)).toMatchObject([{ type: 'user_message_replay', messageUuid: uuid }])
  })

  it('replays a validated expertise snapshot only on the matching user message', () => {
    const id = crypto.randomUUID()
    const uuid = crypto.randomUUID()
    const replay = { type: 'user', uuid, isReplay: true, message: { role: 'user', content: 'Study' } }
    const expected = { type: 'user_message_replay', messageUuid: uuid, content: 'Study' } as const
    const selection: ExpertiseSelection = { version: 1, ids: ['coding'] }
    const expertise = { ...selection, ids: [...selection.ids], instructions: 'discard' }
    const frames = translateCliMessage({ ...replay, expertise }, id)
    expertise.ids[0] = 'research'
    expect(frames).toEqual([{ ...expected, expertise: selection }])
    expect(translateCliMessage({ ...replay, expertise: { version: 1, ids: ['unknown'] } }, id)).toEqual([expected])
    expect(translateCliMessage({ ...replay, expertise, isSynthetic: true }, id)).toEqual([])
    expect(translateCliMessage(replay, id)).toEqual([expected])
  })

  it('reports only observed main-request tiers, separating cooldown from synthetic usage defaults', () => {
    const id = crypto.randomUUID()
    const raw = (event: object, parent?: string) => translateCliMessage({ type: 'stream_event', event, parent_tool_use_id: parent }, id)
    const finish = (state = 'on') => translateCliMessage({
      type: 'result', fast_mode_state: state, usage: { speed: 'standard', service_tier: 'standard' },
    }, id)[0]
    raw({ type: 'message_start', message: { usage: { speed: 'fast' } } })
    raw({ type: 'message_start', message: { usage: { speed: 'standard' } } }, 'child')
    expect(finish()).toMatchObject({ fastModeStatus: 'fast' })
    raw({ type: 'message_start', message: {} })
    expect(finish()).toMatchObject({ fastModeStatus: 'unconfirmed' })
    raw({ type: 'message_delta', usage: { service_tier: 'priority' } })
    expect(finish('off')).toMatchObject({ fastModeStatus: 'priority' })
    expect(finish('cooldown')).toMatchObject({ fastModeStatus: 'cooldown' })
    raw({ type: 'message_start', message: { usage: { speed: 'fast' } } })
    translateCliMessage({ type: 'system', subtype: 'streaming_fallback' }, id)
    expect(finish()).toMatchObject({ fastModeStatus: 'unconfirmed' })
  })

  it('keeps DeepSeek cache token counts separate on result completion events', () => {
    const sessionId = `usage-${crypto.randomUUID()}`

    const messages = translateCliMessage({
      type: 'result',
      subtype: 'success',
      usage: {
        input_tokens: 107_600,
        output_tokens: 11_400,
        cache_read_input_tokens: 4_971_000,
        cache_creation_input_tokens: 10_000,
      },
    }, sessionId)

    expect(messages).toEqual([{
      type: 'message_complete',
      usage: {
        input_tokens: 107_600,
        output_tokens: 11_400,
        cache_read_tokens: 4_971_000,
        cache_creation_tokens: 10_000,
      },
    }])
  })

  it('maps SDK permission cancellation and response events to resolution messages', () => {
    expect(translateCliMessage({
      type: 'control_response', response: { request_id: 'set-model', subtype: 'success' },
    }, 'session-1')).toEqual([])
    expect(translateCliMessage({
      type: 'control_response', request_instance_id: 'instance-1',
      response: { request_id: 'permission-0', subtype: 'success' },
    }, 'session-1')).toEqual([{
      type: 'permission_resolved', requestId: 'permission-0', requestInstanceId: 'instance-1', permissionType: 'tool',
    }])
    expect(translateCliMessage({
      type: 'control_cancel_request',
      request_id: 'permission-1',
    }, 'session-1')).toEqual([{
      type: 'permission_resolved',
      requestId: 'permission-1',
      permissionType: 'tool',
    }])

    expect(translateCliMessage({
      type: 'control_response',
      response: {
        request_id: 'permission-2',
        response: { behavior: 'deny' },
      },
    }, 'session-1')).toEqual([{
      type: 'permission_resolved',
      requestId: 'permission-2',
      permissionType: 'tool',
      allowed: false,
    }])
  })

  it('forwards teammate display_name onto the lead-session permission prompt', () => {
    expect(translateCliMessage({
      type: 'control_request',
      request_id: 'teammate-perm-1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        tool_use_id: 'toolu_teammate',
        input: { command: 'ls' },
        description: 'list files',
        display_name: 'researcher',
      },
    }, 'session-1')).toEqual([{
      type: 'permission_request',
      requestId: 'teammate-perm-1',
      toolName: 'Bash',
      toolUseId: 'toolu_teammate',
      input: { command: 'ls' },
      description: 'list files',
      displayName: 'researcher',
    }])
  })

  it('takes permission identity only from a non-empty SDK agent_id', () => {
    for (const agent_id of ['  sam@alpha  ', undefined, '  ', null, 42]) {
      expect(translateCliMessage({
        type: 'control_request', request_id: 'ask',
        request: { subtype: 'can_use_tool', tool_name: 'Read', input: {}, display_name: 'sam', agent_id },
      }, 'session-1')).toEqual([{
        type: 'permission_request', requestId: 'ask', toolName: 'Read', input: {}, displayName: 'sam',
        ...(agent_id === '  sam@alpha  ' && { agentId: 'sam@alpha' }),
      }])
    }
  })
})

describe('WebSocket handler session title lifecycle', () => {
  afterEach(() => {
    resetSettingsCache()
    __resetWebSocketHandlerStateForTests()
    mock.restore()
  })

  it('replays a persisted custom title when a renderer reconnects before the index refreshes', async () => {
    const sessionId = `title-reconnect-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('安全相关更新分析')

    handleWebSocket.open(ws)
    await flushMicrotasks()

    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'session_title_updated',
      sessionId,
      title: '安全相关更新分析',
    })
  })

  it('does not regenerate a title when a resumed session already has transcript messages', async () => {
    const sessionId = `title-resumed-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'onOutput').mockImplementation(() => {})
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({
      filePath: '/tmp/resumed-session.jsonl',
      projectDir: '/tmp',
      workDir: '/tmp',
      transcriptMessageCount: 4,
      customTitle: null,
    })
    const appendAiTitle = spyOn(sessionService, 'appendAiTitle').mockResolvedValue(undefined)

    handleWebSocket.open(ws)
    ws.sent.length = 0
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: 'Continue the existing investigation',
    }))
    await flushMicrotasks(30)

    expect(appendAiTitle).not.toHaveBeenCalled()
    expect(ws.sent.map((payload) => JSON.parse(payload))).not.toContainEqual(
      expect.objectContaining({ type: 'session_title_updated' }),
    )
  })

  it('keeps private prompt titles in memory when settings change while title saving awaits', async () => {
    const sessionId = `title-private-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'onOutput').mockImplementation(() => {})
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    setSessionSettingsCache({ settings: { cleanupPeriodDays: 0 }, errors: [] })
    let release!: (value: string | null) => void
    const saving = new Promise<string | null>(resolve => { release = resolve })
    spyOn(sessionService, 'getCustomTitle')
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(() => saving)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({
      filePath: '/tmp/private-session.jsonl', projectDir: '/tmp', workDir: '/tmp',
      transcriptMessageCount: 0, customTitle: null,
    })
    const append = spyOn(sessionService, 'appendAiTitle').mockResolvedValue(undefined)
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'PRIVATE delayed prompt' }))
    await flushMicrotasks(30)
    setSessionSettingsCache({ settings: { cleanupPeriodDays: 365 }, errors: [] })
    release(null)
    await flushMicrotasks(30)
    expect(append).toHaveBeenCalledWith(sessionId, 'PRIVATE delayed prompt', false)
    expect(ws.sent.map(payload => JSON.parse(payload))).toContainEqual({
      type: 'session_title_updated', sessionId, title: 'PRIVATE delayed prompt',
    })
  })

  it('does not persist delayed polished titles or later refreshes derived from private turns', async () => {
    spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue({})
    const sessionId = `title-private-complete-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const callbacks = new Set<(message: any) => void>()
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'onOutput').mockImplementation((_id, callback) => { callbacks.add(callback) })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_id, callback) => { callbacks.delete(callback) })
    spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({
      filePath: '/tmp/private-session.jsonl', projectDir: '/tmp', workDir: '/tmp',
      transcriptMessageCount: 0, customTitle: null,
    })
    setSessionSettingsCache({ settings: { cleanupPeriodDays: 0 }, errors: [] })
    const append = spyOn(sessionService, 'appendAiTitle').mockResolvedValue(undefined)
    let release!: (value: string) => void
    const generated = new Promise<string>(resolve => { release = resolve })
    const generate = spyOn(titleService, 'generateTitle').mockImplementation(() => generated)
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'PRIVATE prompt' }))
    await flushMicrotasks(30)
    for (const callback of [...callbacks]) callback({ type: 'result', subtype: 'success', result: 'PRIVATE reply' })
    // Language settings load is async; wait until the controlled model seam starts.
    for (let i = 0; i < 100 && generate.mock.calls.length === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 1))
    }
    expect(generate).toHaveBeenCalledTimes(1)
    setSessionSettingsCache({ settings: { cleanupPeriodDays: 365 }, errors: [] })
    release('PRIVATE polished title')
    await flushMicrotasks(30)
    expect(append).toHaveBeenCalledWith(sessionId, 'PRIVATE polished title', false)
    generate.mockResolvedValue('PRIVATE third-turn summary')
    for (const content of ['PUBLIC second prompt', 'PUBLIC third prompt']) {
      handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content }))
      await flushMicrotasks(30)
      for (const callback of [...callbacks]) callback({ type: 'result', subtype: 'success', result: 'PUBLIC reply' })
      await flushMicrotasks(30)
    }
    for (let i = 0; i < 100 && generate.mock.calls.length < 2; i++) {
      await new Promise(resolve => setTimeout(resolve, 1))
    }
    await flushMicrotasks(30)
    expect(generate).toHaveBeenCalledTimes(2)
    expect(append).toHaveBeenCalledWith(sessionId, 'PRIVATE third-turn summary', false)
  })

  it('ignores /compact for titles without disabling the next real first-message title', async () => {
    const sessionId = `title-compact-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const outputCallbacks = new Set<(cliMsg: any) => void>()
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'onOutput').mockImplementation((_sessionId, callback) => {
      outputCallbacks.add(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_sessionId, callback) => {
      outputCallbacks.delete(callback)
    })
    spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({
      filePath: '/tmp/fresh-session.jsonl',
      projectDir: '/tmp',
      workDir: '/tmp',
      transcriptMessageCount: 0,
      customTitle: null,
    })
    const appendAiTitle = spyOn(sessionService, 'appendAiTitle').mockResolvedValue(undefined)

    handleWebSocket.open(ws)
    ws.sent.length = 0
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: '/compact',
    }))
    await flushMicrotasks(30)

    expect(appendAiTitle).not.toHaveBeenCalled()
    expect(ws.sent.map((payload) => JSON.parse(payload))).not.toContainEqual(
      expect.objectContaining({ type: 'session_title_updated' }),
    )

    for (const callback of [...outputCallbacks]) {
      callback({
        type: 'result',
        subtype: 'success',
        result: '',
        usage: { input_tokens: 0, output_tokens: 0 },
      })
    }
    await flushMicrotasks()

    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: 'Design the renderer cache',
    }))
    await flushMicrotasks(30)

    expect(appendAiTitle).toHaveBeenCalledTimes(1)
    expect(appendAiTitle).toHaveBeenCalledWith(sessionId, 'Design the renderer cache')
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'session_title_updated',
      sessionId,
      title: 'Design the renderer cache',
    })
  })
})

describe('WebSocket approval maintenance gate', () => {
  afterEach(() => {
    migrationMaintenance.resetForTests()
    __resetWebSocketHandlerStateForTests()
    mock.restore()
  })

  it('does not broadcast a retryable rejection for a stale response to an uncertain question', () => {
    const sessionId = crypto.randomUUID()
    const ws = makeClientSocket(sessionId)
    const requestId = 'claimed'
    spyOn(conversationService, 'isPermissionResponsePending').mockReturnValue(true)
    const respond = spyOn(conversationService, 'respondToPermission')
    migrationMaintenance.begin()
    handleWebSocket.message(ws, JSON.stringify({ type: 'permission_response', requestId, allowed: false }))
    expect(respond).not.toHaveBeenCalled()
    expect(ws.sent).toEqual([])
  })

  it.each(['tool', 'computer_use'] as const)('rejects %s approval for every submitting client without consuming the pending owner', async (permissionType) => {
    const sessionId = `maintenance-approval-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    const unrelated = makeClientSocket(`maintenance-unrelated-${crypto.randomUUID()}`)
    const toolRequest = { requestId: 'maintenance-tool', toolName: 'ExitPlanMode', input: {}, autoAnswerDeadline: null }
    const cuRequest = {
      requestId: 'maintenance-cu', reason: 'Inspect another app', apps: [], requestedFlags: {},
      screenshotFiltering: 'native' as const,
    }
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation(() => {})
    spyOn(conversationService, 'getPendingPermissionRequests').mockImplementation(id => id === sessionId ? [toolRequest] : [])
    spyOn(conversationService, 'getPendingPermissionToolName').mockReturnValue(toolRequest.toolName)
    const respond = spyOn(conversationService, 'respondToPermission').mockReturnValue(true)
    const resolveCu = spyOn(computerUseApprovalService, 'resolveApproval')
    const setModel = spyOn(conversationService, 'setModel').mockResolvedValue(true)
    const interrupt = spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    const stop = spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    const start = spyOn(conversationService, 'startSession').mockResolvedValue()
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    const metadata = spyOn(sessionService, 'appendSessionMetadata').mockResolvedValue()
    for (const ws of [first, second, unrelated]) handleWebSocket.open(ws)
    __markActiveTurnForTests(sessionId)
    const approval = computerUseApprovalService.requestApproval(sessionId, cuRequest).catch(error => error)
    const events: SessionTurnEvent[] = []
    const unsubscribe = observeSessionTurns(event => { events.push(event) })
    try {
      for (const ws of [first, second, unrelated]) ws.sent.length = 0
      migrationMaintenance.begin()
      const requestId = permissionType === 'tool' ? toolRequest.requestId : cuRequest.requestId
      const decision = permissionType === 'tool' ? {
        type: 'permission_response', requestId, allowed: true,
        runtimeOverride: { providerId: null, modelId: 'claude-sonnet-5' },
      } : {
        type: 'computer_use_permission_response', requestId,
        response: { granted: [], denied: [], flags: { clipboardRead: false, clipboardWrite: false, systemKeyCombos: false }, userConsented: true },
      }
      handleWebSocket.message(first, JSON.stringify(decision))
      handleWebSocket.message(second, JSON.stringify({ ...decision, inputAttemptId: 'second' }))
      await flushMicrotasks(30)
      const error = {
        type: 'error', code: 'MIGRATION_IN_PROGRESS', message: 'Data migration is in progress',
        requestId, permissionType, approvalOutcome: 'rejected',
      }
      for (const ws of [first, second]) expect(ws.sent.map(payload => JSON.parse(payload))).toEqual([
        error, { ...error, inputAttemptId: 'second' },
      ])
      expect(unrelated.sent).toEqual([])
      expect(conversationService.getPendingPermissionRequests(sessionId)).toEqual([toolRequest])
      expect(computerUseApprovalService.getPendingRequests(sessionId)).toEqual([cuRequest])
      for (const operation of [respond, resolveCu, setModel, interrupt, stop, start, send, metadata]) expect(operation).not.toHaveBeenCalled()
      expect(events).toEqual([])
      for (const ws of [first, second]) {
        ws.sent.length = 0
        handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
        expect(ws.sent.map(payload => JSON.parse(payload))).toEqual([
          { type: 'input_turn_snapshot', messageUuids: [] },
          { type: 'permission_request', ...toolRequest, ...(permissionType === 'tool' && { rejectedInputAttemptIds: ['second'] }) },
          { type: 'computer_use_permission_request', requestId: cuRequest.requestId, request: cuRequest },
          { type: 'permission_requests_snapshot', toolRequestIds: [toolRequest.requestId], computerUseRequestIds: [cuRequest.requestId], turnActive: true },
          { type: 'session_state', turnState: 'running', activeBackgroundTaskIds: [] },
        ])
      }
      migrationMaintenance.resetForTests()
      await flushMicrotasks(30)
      for (const operation of [respond, resolveCu, setModel, interrupt, stop, start, send, metadata]) expect(operation).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
      computerUseApprovalService.cancelSession(sessionId)
      await approval
    }
  })

  it.each([undefined, null, 42, {}, [], ''].map(requestId => ({ requestId })))('does not correlate malformed approval requestId %j during maintenance', ({ requestId }) => {
    const first = makeClientSocket(`maintenance-invalid-${crypto.randomUUID()}`)
    const second = makeClientSocket(first.data.sessionId)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    handleWebSocket.open(first)
    handleWebSocket.open(second)
    first.sent.length = 0
    second.sent.length = 0
    migrationMaintenance.begin()
    for (const type of ['permission_response', 'computer_use_permission_response']) {
      handleWebSocket.message(first, JSON.stringify({ type, requestId }))
    }
    expect(first.sent.map(payload => JSON.parse(payload))).toEqual(Array(2).fill({
      type: 'error', message: 'Data migration is in progress', code: 'MIGRATION_IN_PROGRESS',
    }))
    expect(second.sent).toEqual([])
  })

  it.each([false, true])('settles a rejected IM input during maintenance (active turn: %s)', active => {
    const sessionId = crypto.randomUUID()
    const ws = makeClientSocket(sessionId)
    if (active) __markActiveTurnForTests(sessionId)
    migrationMaintenance.begin()

    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Not admitted', replyAnchor: 'thread-a' }))

    expect(ws.sent.map(payload => JSON.parse(payload))).toEqual([
      { type: 'error', message: 'Data migration is in progress', code: 'MIGRATION_IN_PROGRESS', replyAnchor: 'thread-a' },
      ...(active ? [] : [{ type: 'status', state: 'idle' }]),
    ])
  })

  it.each([false, true])('returns an unadmitted CLI input only to its sender during maintenance (active turn: %s)', active => {
    const sessionId = crypto.randomUUID()
    const sender = makeClientSocket(sessionId)
    const peer = makeClientSocket(sessionId)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    handleWebSocket.open(sender)
    handleWebSocket.open(peer)
    if (active) __markActiveTurnForTests(sessionId)
    sender.sent.length = peer.sent.length = 0
    migrationMaintenance.begin()
    const prompt = { type: 'user_message', content: 'Draft', clientMessageId: 'draft-1', inputAttemptId: 'approval-only' }
    handleWebSocket.message(sender, JSON.stringify(prompt))
    for (const fields of [{ clientMessageId: 'invalid id' }, { guideId: 'guide' }, { content: '/clear' }]) {
      handleWebSocket.message(sender, JSON.stringify({ ...prompt, ...fields }))
    }
    const error = { type: 'error', code: 'MIGRATION_IN_PROGRESS', message: 'Data migration is in progress' }
    expect(sender.sent.map(raw => JSON.parse(raw))).toEqual([
      { ...error, clientMessageId: prompt.clientMessageId, retryable: true },
      ...(active ? [] : [{ type: 'status', state: 'idle' }]),
      error, error, error,
    ])
    if (active) {
      const interrupt = spyOn(conversationService, 'sendInterrupt')
      handleWebSocket.message(sender, JSON.stringify({ type: 'stop_generation' }))
      expect(JSON.parse(sender.sent.at(-1)!)).toEqual(error)
      expect(interrupt).not.toHaveBeenCalled()
      expect(getSessionTurnState(sessionId)).toBe('running')
    }
    expect(peer.sent).toEqual([])
    expect(send).not.toHaveBeenCalled()
  })

  it('keeps ordinary messages blocked and ping available during maintenance', async () => {
    const ws = makeClientSocket(`maintenance-ordinary-${crypto.randomUUID()}`)
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    const interrupt = spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    const metadata = spyOn(sessionService, 'appendSessionMetadata').mockResolvedValue()
    migrationMaintenance.begin()
    for (const message of [
      { type: 'user_message', content: 'Do not submit', requestId: 'not-an-approval' },
      { type: 'stop_generation' },
      { type: 'set_cli_runtime', cliRuntimeId: 'installed' },
      { type: 'set_runtime_config', providerId: null, modelId: 'claude-sonnet-5' },
    ]) handleWebSocket.message(ws, JSON.stringify(message))
    handleWebSocket.message(ws, JSON.stringify({ type: 'ping' }))
    await flushMicrotasks(30)
    expect(ws.sent.map(payload => JSON.parse(payload))).toEqual([
      ...Array(4).fill({ type: 'error', message: 'Data migration is in progress', code: 'MIGRATION_IN_PROGRESS' }),
      { type: 'pong' },
    ])
    for (const operation of [send, interrupt, metadata]) expect(operation).not.toHaveBeenCalled()
  })
})

describe('WebSocket handler session isolation', () => {
  afterEach(() => {
    migrationMaintenance.resetForTests()
    __resetWebSocketHandlerStateForTests()
    __resetDisconnectGraceMsForTests()
    mock.restore()
  })

  it('ignores stale disconnects from an older socket for the same session', () => {
    const sessionId = `duplicate-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    const clearCallbacks = spyOn(conversationService, 'clearOutputCallbacks')
    const cancelComputerUse = spyOn(computerUseApprovalService, 'cancelSession')

    handleWebSocket.open(first)
    handleWebSocket.open(second)
    clearCallbacks.mockClear()
    cancelComputerUse.mockClear()

    handleWebSocket.close(first, 1000, 'stale tab closed')

    expect(getActiveSessionIds()).toContain(sessionId)
    expect(clearCallbacks).not.toHaveBeenCalled()
    expect(cancelComputerUse).not.toHaveBeenCalled()
  })

  it('falls back to persisted workDir when a queued runtime restart loses its active session', async () => {
    const sessionId = `runtime-restart-workdir-${crypto.randomUUID()}`
    const persistedWorkDir = '/persisted/runtime-project'
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue('')
    const getPersistedWorkDir = spyOn(sessionService, 'getSessionWorkDir')
      .mockResolvedValue(persistedWorkDir)

    await expect(__resolveRuntimeRestartWorkDirForTests(sessionId))
      .resolves.toBe(persistedWorkDir)
    expect(getPersistedWorkDir).toHaveBeenCalledWith(sessionId)
  })

  it('rejects a runtime restart when no active or persisted workDir remains', async () => {
    const sessionId = `runtime-restart-missing-workdir-${crypto.randomUUID()}`
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue('')
    spyOn(sessionService, 'getSessionWorkDir').mockResolvedValue(null)

    await expect(__resolveRuntimeRestartWorkDirForTests(sessionId))
      .rejects.toThrow(`Unable to resolve working directory for session: ${sessionId}`)
  })

  it('rejects an old SDK socket after the same session starts with a new token', () => {
    const sessionId = `sdk-token-replacement-${crypto.randomUUID()}`
    let currentToken = 'old-sdk-token'
    const oldSocket = makeSdkSocket(sessionId, currentToken)
    const newSocket = makeSdkSocket(sessionId, 'new-sdk-token')
    spyOn(conversationService, 'authorizeSdkConnection').mockImplementation(
      (_sessionId, token) => token === currentToken,
    )
    spyOn(conversationService, 'attachSdkConnection').mockReturnValue(true)
    const handleSdkPayload = spyOn(conversationService, 'handleSdkPayload').mockImplementation(
      () => {},
    )

    handleWebSocket.open(oldSocket)
    currentToken = 'new-sdk-token'
    handleWebSocket.message(oldSocket, JSON.stringify({
      type: 'system',
      subtype: 'task_started',
      task_id: 'agent-from-old-runtime',
      task_type: 'local_agent',
    }))

    // 4003 is in the CLI transport's PERMANENT_CLOSE_CODES: the superseded
    // runtime shuts down instead of reconnecting with its stale token.
    expect(oldSocket.close).toHaveBeenCalledWith(4003, 'Stale SDK token')
    expect(handleSdkPayload).not.toHaveBeenCalled()

    handleWebSocket.open(newSocket)
    const currentPayload = JSON.stringify({ type: 'system', subtype: 'init' })
    handleWebSocket.message(newSocket, currentPayload)

    expect(newSocket.close).not.toHaveBeenCalled()
    expect(handleSdkPayload).toHaveBeenCalledTimes(1)
    expect(handleSdkPayload.mock.calls[0]?.[0]).toBe(sessionId)
    expect(handleSdkPayload.mock.calls[0]?.[1]).toBe(currentPayload)
  })

  it('closes a dropped attach with a retryable status instead of reporting a usable socket', () => {
    const socket = makeSdkSocket('sdk-drop', 'fixture')
    spyOn(conversationService, 'authorizeSdkConnection').mockReturnValue(true)
    spyOn(conversationService, 'attachSdkConnection').mockReturnValue(false)
    handleWebSocket.open(socket)
    expect(socket.close).toHaveBeenCalledWith(1011, 'SDK channel unavailable')
  })

  it('rejects an SDK socket for a runtime the server does not own with a permanent close code', () => {
    const sessionId = `sdk-unknown-runtime-${crypto.randomUUID()}`
    const socket = makeSdkSocket(sessionId, 'token-from-a-forgotten-runtime')
    const attach = spyOn(conversationService, 'attachSdkConnection')

    handleWebSocket.open(socket)

    // With 1008 the CLI retried, and every accepted upgrade reset its give-up
    // budget, so a CLI the server had lost track of reconnected forever.
    expect(socket.close).toHaveBeenCalledWith(4003, 'Invalid SDK token')
    expect(attach).not.toHaveBeenCalled()
  })

  it('closes and removes an active client socket when a session is deleted', () => {
    const sessionId = `delete-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const clearCallbacks = spyOn(conversationService, 'clearOutputCallbacks')
    const cancelComputerUse = spyOn(computerUseApprovalService, 'cancelSession')

    handleWebSocket.open(ws)

    expect(closeSessionConnection(sessionId, 'session deleted')).toBe(true)

    expect(getActiveSessionIds()).not.toContain(sessionId)
    expect(ws.close).toHaveBeenCalledWith(1000, 'session deleted')
    expect(clearCallbacks).toHaveBeenCalledWith(sessionId)
    expect(cancelComputerUse).toHaveBeenCalledWith(sessionId)
  })

  it('UI Stop interrupts the team runtime when the leader has no active turn', () => {
    const sessionId = `idle-team-stop-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation(() => {})
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    const interrupt = spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    expect(interrupt).toHaveBeenCalledTimes(1)
    expect(interrupt).toHaveBeenCalledWith(sessionId)
  })

  it('restores a waiting teammate permission after the leader completes its turn', () => {
    const sessionId = `worker-permission-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    const output = mockSessionOutput()
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([{ requestId: 'worker-request', toolName: 'Read', input: {}, displayName: 'researcher', agentId: 'researcher@team' }])
    handleWebSocket.open(ws)
    output.emit({ type: 'control_request', request_id: 'worker-request', request: { subtype: 'can_use_tool', tool_name: 'Read', input: {}, display_name: 'researcher', agent_id: 'researcher@team' } })
    output.emit({ type: 'result', subtype: 'success', result: 'leader done', usage: {} })
    const messages = ws.sent.map(payload => JSON.parse(payload))
    const complete = messages.findLastIndex(message => message.type === 'message_complete')
    expect(complete).toBeGreaterThan(-1)
    const prompt = { type: 'permission_request', requestId: 'worker-request', toolName: 'Read', input: {}, displayName: 'researcher', agentId: 'researcher@team' }
    expect(messages.slice(0, complete).filter(message => message.type === 'permission_request')).toEqual([prompt, prompt])
    expect(messages.slice(complete + 1)).toContainEqual(prompt)
  })

  it.each(['control_response', 'control_cancel_request'])('approval instance survives a reentrant worker %s on the lead', type => {
    const sessionId = crypto.randomUUID()
    const worker = crypto.randomUUID()
    const ws = makeClientSocket(sessionId)
    const sessions = (conversationService as any).sessions
    const fixture = () => ({
      pendingPermissionRequests: new Map(), outputCallbacks: [], sdkMessages: [], cliRuntime: { cliRuntimeId: 'bundled' },
    })
    const send = mock(() => {
      conversationService.handleSdkPayload(worker, JSON.stringify({
        type, request_instance_id: 'forged',
        ...(type === 'control_response'
          ? { response: { request_id: 'same', response: { behavior: 'deny' } } }
          : { request_id: 'same' }),
      }))
      return -1
    })
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
    const respond = spyOn(conversationService, 'respondToPermission')
    sessions.set(sessionId, fixture())
    sessions.set(worker, {
      ...fixture(), teamWorker: { parentSessionId: sessionId, name: 'sam', teamName: 'alpha' }, sdkSocket: { send },
    })
    try {
      handleWebSocket.open(ws)
      conversationService.handleSdkPayload(worker, JSON.stringify({
        type: 'control_request', request_id: 'same', request: { subtype: 'can_use_tool', tool_name: 'Read', input: {} },
      }))
      const frames = () => ws.sent.map(raw => JSON.parse(raw))
      const instance = frames().find(frame => frame.type === 'permission_request')?.requestInstanceId
      expect(instance).toBeString()
      handleWebSocket.message(ws, JSON.stringify({ type: 'permission_response', requestId: 'same', allowed: true }))
      expect(send).toHaveBeenCalledTimes(1)
      expect(respond.mock.calls.map(call => call[9])).toEqual([instance])
      expect(frames().filter(frame => frame.type === 'permission_resolved' || frame.type === 'error')).toEqual([{
        type: 'permission_resolved', requestId: 'same', requestInstanceId: instance, permissionType: 'tool',
        ...(type === 'control_response' && { allowed: false }),
      }])
    } finally {
      sessions.delete(worker)
      sessions.delete(sessionId)
    }
  })

  it('approval instance follows the worker exit cancellation to the lead alongside a legacy prompt', async () => {
    const sessionId = crypto.randomUUID()
    const workerId = crypto.randomUUID()
    const ws = makeClientSocket(sessionId)
    const sessions = (conversationService as any).sessions
    const proc = { pid: 0, exited: Promise.resolve(1) }
    const fixture = () => ({
      pendingPermissionRequests: new Map(), sdkMessages: [], outputCallbacks: [], cliRuntime: { cliRuntimeId: 'bundled' },
    })
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
    sessions.set(sessionId, fixture())
    sessions.set(workerId, {
      ...fixture(), proc, outputDrain: Promise.resolve(), teamWorker: { parentSessionId: sessionId, name: 'sam', teamName: 'alpha' },
      pendingPermissionRequests: new Map([['legacy', { toolName: 'Read', input: {} }]]),
    })
    try {
      handleWebSocket.open(ws)
      conversationService.handleSdkPayload(workerId, JSON.stringify({
        type: 'control_request', request_id: 'current', request: { subtype: 'can_use_tool', tool_name: 'Read', input: {} },
      }))
      const frames = () => ws.sent.map(raw => JSON.parse(raw))
      const instance = frames().find(frame => frame.type === 'permission_request' && frame.requestId === 'current')?.requestInstanceId
      expect(instance).toBeString()
      const cancellations: unknown[] = []
      conversationService.onOutput(sessionId, event => {
        if (event.type === 'control_cancel_request') cancellations.push(event)
      })
      await conversationService['handleProcessExit'](workerId, sessions.get(workerId).proc, 1)
      expect(cancellations).toEqual([
        { type: 'control_cancel_request', request_id: 'legacy' },
        { type: 'control_cancel_request', request_id: 'current', request_instance_id: instance },
      ])
      expect(frames().filter(frame => frame.type === 'permission_resolved')).toEqual([
        { type: 'permission_resolved', requestId: 'legacy', permissionType: 'tool' },
        { type: 'permission_resolved', requestId: 'current', requestInstanceId: instance, permissionType: 'tool' },
      ])
      expect(conversationService.getPendingPermissionRequests(sessionId)).toEqual([])
    } finally {
      sessions.delete(workerId)
      sessions.delete(sessionId)
    }
  })

  it.each(['activity', 'attachment'])('approval instance binds %s cancellation before the question is replaced', async path => {
    const sessionId = crypto.randomUUID()
    const ws = makeClientSocket(sessionId)
    const sessions = (conversationService as any).sessions
    const question = (requestInstanceId: string) => ({ toolName: 'AskUserQuestion', input: {}, requestInstanceId })
    const pending = new Map([['same', question('original')]])
    const replacement = question('replacement')
    const cancel = conversationService.cancelAutoQuestionAnswer.bind(conversationService)
    const activity = spyOn(conversationService, 'cancelAutoQuestionAnswer').mockImplementation((...args) => {
      pending.set('same', replacement)
      cancel(...args)
    })
    const prepare = spyOn(conversationService, 'materializePermissionAttachments').mockResolvedValue([])
    const respond = spyOn(conversationService, 'respondToPermission')
    sessions.set(sessionId, { pendingPermissionRequests: pending, outputCallbacks: [] })
    try {
      handleWebSocket.message(ws, JSON.stringify(path === 'activity'
        ? { type: 'ask_user_question_activity', requestId: 'same', requestInstanceId: 'original' }
        : { type: 'permission_response', requestId: 'same', allowed: true, attachments: [{ type: 'image' }] }))
      await flushMicrotasks()
      expect(activity).toHaveBeenCalledWith(sessionId, 'same', 'original')
      expect(replacement).not.toHaveProperty('autoAnswerCancelled')
      expect(prepare).not.toHaveBeenCalled()
      expect(respond).not.toHaveBeenCalled()
      expect(ws.sent).toEqual([])
    } finally {
      sessions.delete(sessionId)
    }
  })

  it('approval instance releases an uncertain response lock only for a new holder of the same ID', () => {
    const sessionId = crypto.randomUUID()
    const ws = makeClientSocket(sessionId)
    const pending = { requestId: 'same', requestInstanceId: 'first', toolName: 'Read', input: {} }
    spyOn(conversationService, 'getPendingPermissionToolName').mockImplementation((_id, _requestId, instance) =>
      instance === undefined || instance === pending.requestInstanceId ? pending.toolName : undefined)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([pending])
    const respond = spyOn(conversationService, 'respondToPermission').mockReturnValue(true)
      .mockImplementationOnce(() => { throw new Error('lost receipt') })
    const answer = (requestInstanceId?: string) => handleWebSocket.message(ws, JSON.stringify({
      type: 'permission_response', requestId: 'same', requestInstanceId, allowed: false,
    }))
    answer()
    answer()
    expect(respond).toHaveBeenCalledTimes(1)
    expect(JSON.parse(ws.sent.at(-1)!)).toMatchObject({ approvalOutcome: 'uncertain', requestInstanceId: 'first' })
    pending.requestInstanceId = 'replacement'
    pending.input = {}
    answer('replacement')
    expect(respond.mock.calls.map(call => call[9])).toEqual(['first', 'replacement'])
  })

  it('binds mobile decisions to the pending SDK instance across replacement, reconnect and attachment work', async () => {
    const sessionId = crypto.randomUUID()
    const sessions = (conversationService as any).sessions
    const ws = makeClientSocket(sessionId)
    const send = mock(() => 1)
    const install = (tool: string) => {
      sessions.set(sessionId, {
        pendingPermissionRequests: new Map(), sdkMessages: [], outputCallbacks: [],
        sdkSocket: { send }, cliRuntime: { cliRuntimeId: 'bundled' },
      })
      conversationService.handleSdkPayload(sessionId, JSON.stringify({
        type: 'control_request', request_id: 'same',
        request: { subtype: 'can_use_tool', tool_name: tool, tool_use_id: 'same', input: {}, request_instance_id: 'forged' },
      }))
      handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
      const prompt = ws.sent.map(raw => JSON.parse(raw)).findLast(frame => frame.type === 'permission_request')
      const row = listMobileSessionActivity().find(item => item.id === sessionId)
      const instance = row && 'requestInstanceId' in row ? row.requestInstanceId : undefined
      expect(instance).toBeString()
      expect(instance).not.toBe('forged')
      expect(prompt?.requestInstanceId).toBe(instance)
      return prompt.requestInstanceId
    }
    const answer = (requestInstanceId: unknown, attachments?: unknown[]) =>
      handleWebSocket.message(ws, JSON.stringify({
        type: 'permission_response', requestId: 'same', allowed: true, requestInstanceId, attachments,
      }))
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
    spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue({ autoQuestion: { enabled: false } } as never)
    const prepare = spyOn(conversationService, 'materializePermissionAttachments').mockResolvedValue([])
    try {
      const old = install('Read')
      handleWebSocket.open(ws)
      const next = install('Read')
      expect(next).not.toBe(old)
      ws.sent.length = 0
      for (const invalid of [old, null, '', 0, 'forged']) answer(invalid, [{}])
      expect(prepare).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
      expect(ws.sent.map(raw => JSON.parse(raw))).toContainEqual(expect.objectContaining({
        type: 'permission_request', requestId: 'same', requestInstanceId: next,
      }))
      answer(next)
      answer(next)
      expect(send).toHaveBeenCalledTimes(1)
      expect(ws.sent.map(raw => JSON.parse(raw))).toContainEqual(expect.objectContaining({
        type: 'permission_resolved', requestId: 'same', requestInstanceId: next,
      }))
      const question = install('AskUserQuestion')
      handleWebSocket.message(ws, JSON.stringify({ type: 'ask_user_question_activity', requestId: 'same', requestInstanceId: old }))
      expect(sessions.get(sessionId).pendingPermissionRequests.get('same').autoAnswerCancelled).toBeUndefined()
      answer(question, [{}])
      expect(prepare).toHaveBeenCalledTimes(1)
      const replacement = install('AskUserQuestion')
      await flushMicrotasks()
      expect(send).toHaveBeenCalledTimes(1)
      expect(sessions.get(sessionId).pendingPermissionRequests.get('same').autoAnswerCancelled).toBeUndefined()
      handleWebSocket.message(ws, JSON.stringify({ type: 'ask_user_question_activity', requestId: 'same', requestInstanceId: replacement }))
      expect(sessions.get(sessionId).pendingPermissionRequests.get('same').autoAnswerCancelled).toBe(true)
      answer(replacement)
      expect(send).toHaveBeenCalledTimes(2)
      install('Read')
      answer(undefined)
      expect(send).toHaveBeenCalledTimes(3)
      const uncertain = install('Read')
      send.mockImplementationOnce(() => { throw new Error('lost receipt') })
      answer(uncertain)
      answer(uncertain)
      expect(send).toHaveBeenCalledTimes(4)
      const fresh = install('Read')
      answer(uncertain)
      expect(send).toHaveBeenCalledTimes(4)
      answer(fresh)
      expect(send).toHaveBeenCalledTimes(5)
    } finally {
      sessions.delete(sessionId)
    }
  })

  it('keeps same-name worker permissions distinct on delivery, countdown, cancellation and sync', async () => {
    const sessionId = crypto.randomUUID()
    const sessions = (conversationService as any).sessions
    const live = makeClientSocket(sessionId)
    const cold = makeClientSocket(sessionId)
    const fixture = () => ({
      sdkToken: 'test', sdkMessages: [], pendingPermissionRequests: new Map(), outputCallbacks: [],
      cliRuntime: { cliRuntimeId: 'bundled' },
    })
    const workers = ['alpha', 'beta'].map(teamName => ({
      id: crypto.randomUUID(), teamName, sent: [] as string[],
    }))
    const prompts = (ws: typeof live, requestId: string) => ws.sent.map(raw => JSON.parse(raw))
      .filter(frame => frame.type === 'permission_request' && frame.requestId === requestId)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
    spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue({ autoQuestion: { enabled: true, timeoutMinutes: 1 } } as never)
    sessions.set(sessionId, fixture())
    try {
      handleWebSocket.open(live)
      for (const { id, teamName, sent } of workers) {
        sessions.set(id, {
          ...fixture(), teamWorker: { parentSessionId: sessionId, name: 'sam', teamName },
          sdkSocket: { send: (line: string) => sent.push(JSON.parse(line).response.request_id) },
        })
        const sdk = makeSdkSocket(id, 'test')
        for (const tool of ['Read', 'AskUserQuestion']) {
          handleWebSocket.message(sdk, JSON.stringify({
            type: 'control_request', request_id: teamName + tool,
            request: { subtype: 'can_use_tool', tool_name: tool, tool_use_id: tool, input: {}, agent_id: 'wrong' },
          }))
        }
      }
      await flushMicrotasks()
      handleWebSocket.message(live, JSON.stringify({ type: 'ask_user_question_activity', requestId: 'betaAskUserQuestion' }))
      handleWebSocket.open(cold)
      handleWebSocket.message(cold, JSON.stringify({ type: 'sync_state' }))
      for (const { teamName } of workers) {
        const deadlines = prompts(live, teamName + 'AskUserQuestion').map(frame => frame.autoAnswerDeadline)
        expect(deadlines).toEqual([undefined, expect.any(Number), ...(teamName === 'beta' ? [null] : [])])
        for (const tool of ['Read', 'AskUserQuestion']) {
          const requestId = teamName + tool
          const initial = prompts(live, requestId)
          const restored = prompts(cold, requestId)
          expect(initial.length).toBeGreaterThan(0)
          expect(restored).toHaveLength(2)
          expect(initial[0].requestInstanceId).toBeString()
          for (const frame of [...initial, ...restored]) {
            expect(frame).toMatchObject({ agentId: 'sam@' + teamName, displayName: 'sam', toolUseId: tool, requestInstanceId: initial[0].requestInstanceId })
          }
          expect(restored).toEqual([initial.at(-1), initial.at(-1)])
          const other = prompts(live, (teamName === 'alpha' ? 'beta' : 'alpha') + tool)[0]
          const response = { type: 'permission_response', requestId, allowed: true, agentId: 'wrong' }
          handleWebSocket.message(makeClientSocket(sessionId), JSON.stringify({ ...response, requestInstanceId: other.requestInstanceId }))
          expect(conversationService.hasPendingPermissionRequest(sessionId, requestId)).toBe(true)
          const decision = JSON.stringify({ ...response, requestInstanceId: initial[0].requestInstanceId })
          handleWebSocket.message(cold, decision)
          handleWebSocket.message(live, decision)
        }
      }
      for (const { teamName, sent } of workers) expect(sent).toEqual([teamName + 'Read', teamName + 'AskUserQuestion'])
      expect(conversationService.getPendingPermissionRequests(sessionId)).toEqual([])
    } finally {
      for (const { id } of workers) {
        for (const pending of sessions.get(id)?.pendingPermissionRequests.values() ?? []) {
          ;(conversationService as any).clearAutoAnswerWait(pending)
        }
        sessions.delete(id)
      }
      sessions.delete(sessionId)
    }
  })

  it('replays pending permission requests when a client reconnects', () => {
    const sessionId = `permission-reconnect-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation(() => {})
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([
      {
        requestId: 'request-ask-1',
        toolName: 'AskUserQuestion',
        autoAnswerDeadline: 1_800_000_030_000,
        toolUseId: 'tool-ask-1',
        input: {
          questions: [
            {
              header: 'Scope',
              question: 'Which scope?',
              options: [{ label: 'A', description: 'First' }, { label: 'B', description: 'Second' }],
            },
          ],
        },
        description: 'Answer questions?',
      },
    ])

    handleWebSocket.open(ws)

    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'permission_request',
      requestId: 'request-ask-1',
      toolName: 'AskUserQuestion',
      rejectedAttachmentAttemptId: null,
      autoAnswerDeadline: 1_800_000_030_000,
      toolUseId: 'tool-ask-1',
      input: {
        questions: [
          {
            header: 'Scope',
            question: 'Which scope?',
            options: [{ label: 'A', description: 'First' }, { label: 'B', description: 'Second' }],
          },
        ],
      },
      description: 'Answer questions?',
    })
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'permission_requests_snapshot',
      toolRequestIds: ['request-ask-1'],
      computerUseRequestIds: [],
      turnActive: false,
    })
  })

  it.each([
    ['worker', 'first'],
    ['lead', 'first'],
    ['worker', 'second'],
    ['lead', 'second'],
  ] as const)('blocks ambiguous actions and keeps a colliding request through partial settlement (%s and worker, %s cancelled first)', async (owner, cancelled) => {
    const sessionId = crypto.randomUUID()
    const ws = makeClientSocket(sessionId)
    const peer = makeClientSocket(sessionId)
    const sessions = (conversationService as unknown as { sessions: Map<string, unknown> }).sessions
    const owners = [owner === 'lead' ? sessionId : crypto.randomUUID(), crypto.randomUUID()] as const
    const send = mock(() => 1)
    const prepare = spyOn(conversationService, 'materializePermissionAttachments').mockResolvedValue([])
    const raw = JSON.stringify({
      type: 'control_request', request_id: 'shared',
      request: { subtype: 'can_use_tool', tool_name: 'Read', input: {} },
    })
    const answer = JSON.stringify({
      type: 'permission_response', requestId: 'shared', allowed: true, agentId: 'sam@second',
      attachments: [{ type: 'image' }],
    })
    const messages = (type: string) => ws.sent.map(line => JSON.parse(line)).filter(frame => frame.type === type)
    const fixture = () => ({
      pendingPermissionRequests: new Map(), sdkMessages: [], outputCallbacks: [], sdkSocket: { send },
      cliRuntime: { cliRuntimeId: 'bundled' },
    })
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
    sessions.set(sessionId, fixture())
    try {
      handleWebSocket.open(ws)
      handleWebSocket.open(peer)
      owners.forEach((id, index) => {
        if (id !== sessionId) {
          sessions.set(id, {
            ...fixture(), teamWorker: { name: 'sam', teamName: index ? 'second' : 'first', parentSessionId: sessionId },
          })
        }
        conversationService.handleSdkPayload(id, raw)
      })
      const requests = messages('permission_request')
      expect(requests).toHaveLength(2)
      expect(requests[0].requestInstanceId).not.toBe(requests[1].requestInstanceId)
      expect(requests.at(-1)).toMatchObject({ agentId: 'sam@second', submitting: true })
      for (const frame of requests) {
        handleWebSocket.message(ws, JSON.stringify({ ...JSON.parse(answer), requestInstanceId: frame.requestInstanceId }))
      }
      handleWebSocket.message(ws, answer)
      const cancel = JSON.stringify({ type: 'control_cancel_request', request_id: 'shared' })
      const first = cancelled === 'first' ? 0 : 1
      const last = first === 0 ? 1 : 0
      conversationService.handleSdkPayload(owners[first], cancel)
      expect(messages('permission_resolved')).toHaveLength(0)
      handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
      const remaining = messages('permission_request').at(-1)
      expect(remaining.requestInstanceId).toBe(requests[last].requestInstanceId)
      expect(remaining.agentId).toBe(requests[last].agentId)
      expect(remaining.submitting).toBe(true)
      handleWebSocket.message(ws, answer)
      await flushMicrotasks()
      expect(prepare).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
      conversationService.handleSdkPayload(sessionId, JSON.stringify({
        type: 'control_request', request_id: 'independent', request: { subtype: 'can_use_tool', tool_name: 'Read', input: {} },
      }))
      conversationService.handleSdkPayload(owners[last], cancel)
      expect(messages('permission_resolved')).toEqual([expect.objectContaining({
        requestId: 'shared', requestInstanceId: remaining.requestInstanceId,
      })])
      for (const client of [ws, peer]) {
        const handoff = new ApprovalHandoff(crypto.randomUUID(), sessionId)
        let state = createChatState(sessionId)
        let independentPrompts = 0
        try {
          for (const raw of client.sent) {
            const event = parseServerEvent(JSON.parse(raw))
            if (event?.type === 'permission_request' && event.requestId === 'independent') independentPrompts++
            if (event && handoff.observe(event)) state = chatReducer(state, event)
          }
          expect(independentPrompts).toBe(1)
          expect(state.permissions.map(request => request.requestId)).toEqual(['independent'])
        } finally {
          handoff.dispose()
        }
      }
    } finally {
      for (const id of [sessionId, ...owners]) sessions.delete(id)
    }
  })

  it('respects an SDK cancellation received inside an accepted permission send', () => {
    const sessionId = crypto.randomUUID()
    const ws = makeClientSocket(sessionId)
    const sessions = (conversationService as any).sessions
    const send = mock(() => {
      conversationService.handleSdkPayload(sessionId, JSON.stringify({ type: 'control_cancel_request', request_id: 'ask' }))
      return -1
    })
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
    sessions.set(sessionId, {
      pendingPermissionRequests: new Map([['ask', { toolName: 'Read', input: {} }]]),
      sdkMessages: [], sdkSocket: { send }, outputCallbacks: [], cliRuntime: { cliRuntimeId: 'bundled' },
    })
    try {
      handleWebSocket.open(ws)
      const answer = JSON.stringify({ type: 'permission_response', requestId: 'ask', allowed: true })
      handleWebSocket.message(ws, answer)
      handleWebSocket.message(ws, answer)
      expect(send).toHaveBeenCalledTimes(1)
      expect(ws.sent.map(line => JSON.parse(line)).filter(frame => frame.type === 'permission_resolved')).toEqual([
        { type: 'permission_resolved', requestId: 'ask', permissionType: 'tool' },
      ])
    } finally {
      sessions.delete(sessionId)
    }
  })

  it.each([
    ['agent', 'reviewer', '/agent reviewer Review', true],
    ['workflow', 'audit', '/audit Review', true],
    ['workflow', 'audit', '/audited Review', false],
    ['agent', 'reviewer', '/agent reviewer2 Review', false],
    ['workflow', 'audit', 'comment /audit Review', false],
    ['skill', 'audit', '/audit Review', false],
  ] as const)('passes only the active single %s selection %s for %s', async (kind, name, body, valid) => {
    const sessionId = crypto.randomUUID()
    const ws = makeClientSocket(sessionId)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation(() => {})
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({
      filePath: '/tmp/command.jsonl', projectDir: '/tmp', workDir: '/tmp', transcriptMessageCount: 1, customTitle: null,
    })
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    handleWebSocket.open(ws)
    const context = 'Referenced chat context:\nAssistant message:\n```\n/audit quoted\n```\n\n'
    const selectedCommand = { kind, name, contextLength: context.length }
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message', content: context + body, selectedCommand: { ...selectedCommand, extra: true },
    }))
    await flushMicrotasks(30)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]![1]).toBe(context + body)
    const expected = valid && kind !== 'skill' ? { kind, name, contextLength: context.length } : undefined
    expect(send.mock.calls[0]![3]?.selectedCommand).toEqual(expected)
  })

  it.each(['Review the paper', '/agent reviewer Review the paper'])('passes only validated expertise IDs to the active CLI for %s', async (content) => {
    const sessionId = `expertise-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    ws.data.localRuntimeControl = true
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'supportsExpertise').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation(() => {})
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({
      filePath: '/tmp/expertise.jsonl', projectDir: '/tmp', workDir: '/tmp', transcriptMessageCount: 1, customTitle: null,
    })
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    handleWebSocket.open(ws)
    const expertise: ExpertiseSelection = { version: 1, ids: ['research', 'coding'] }
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message', content, expertise: { ...expertise, instructions: 'untrusted' },
    }))
    await flushMicrotasks(30)
    expect(send).toHaveBeenCalledWith(sessionId, content, undefined, expect.objectContaining({ expertise }))
    expect(send.mock.calls[0]?.[3]?.expertise).toEqual(expertise)
  })

  it.each([
    { agentProfile: 'lean' }, { cliRuntimeId: 'installed' }, { isTeamWorker: true },
    { executionBinding: { driverId: 'dsh-native' } }, { executionBinding: { driverId: 'acp' } },
  ])('rejects expertise on incompatible launches before startup %j', async info => {
    const sessionId = `expertise-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    ws.data.localTrustedRequest = true
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(info as any)
    const start = spyOn(conversationService, 'startSession').mockResolvedValue()
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message', content: 'Review', clientMessageId: 'draft', expertise: { version: 1, ids: ['research'] },
    }))
    await flushMicrotasks(30)
    expect(start).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(ws.sent.map(s => JSON.parse(s))).toContainEqual(expect.objectContaining({
      type: 'error', message: 'Expertise requires the bundled standard CLI.', clientMessageId: 'draft', retryable: true,
    }))
  })

  it.each([{}, { localTrustedRequest: true, h5Authorization: 'fixture' }, { localRuntimeControl: true, remoteDeviceId: 'fixture' }])(
    'rejects expertise from untrusted or remote clients %j', async identity => {
      const ws = makeClientSocket(`expertise-${crypto.randomUUID()}`)
      Object.assign(ws.data, identity)
      const start = spyOn(conversationService, 'startSession').mockResolvedValue()
      const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
      await handleWebSocket.message(ws, JSON.stringify({
        type: 'user_message', content: 'Review', expertise: { version: 1, ids: ['research'] },
      }))
      expect(ws.sent.map(s => JSON.parse(s))).toContainEqual(expect.objectContaining({ code: 'EXPERTISE_INVALID' }))
      expect(start).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
    },
  )

  it('correlates a refused expertise input only with its sending desktop before dispatch', async () => {
    const sessionId = crypto.randomUUID()
    const ws = makeClientSocket(sessionId)
    const peer = makeClientSocket(sessionId)
    ws.data.localTrustedRequest = true
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
    const start = spyOn(conversationService, 'startSession').mockResolvedValue()
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    handleWebSocket.open(ws)
    handleWebSocket.open(peer)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message', content: 'Study', clientMessageId: 'draft-1',
      expertise: { version: 1, ids: ['unknown'] },
    }))
    await flushMicrotasks(30)
    expect(ws.sent.map(raw => JSON.parse(raw)).filter(frame => frame.type === 'error')).toEqual([
      expect.objectContaining({ code: 'USER_TURN_FAILED', retryable: true, clientMessageId: 'draft-1' }),
    ])
    expect(peer.sent.map(raw => JSON.parse(raw)).some(frame => frame.type === 'error' || frame.clientMessageId)).toBe(false)
    expect(start).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('rejects unsupported expertise before starting the CLI or dispatching input', async () => {
    const ws = makeClientSocket(`expertise-${crypto.randomUUID()}`)
    ws.data.localRuntimeControl = true
    const start = spyOn(conversationService, 'startSession').mockResolvedValue()
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    for (const expertise of [null, { version: 1, ids: ['admin'] }, { version: 2, ids: [] }]) {
      handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Review', expertise }))
    }
    await flushMicrotasks(10)
    expect(ws.sent.filter(item => JSON.parse(item).code === 'EXPERTISE_INVALID')).toHaveLength(3)
    expect(start).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('rejects plan mode for lean sessions before inactive persistence or active transition', async () => {
    const sessionId = `lean-plan-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({ agentProfile: 'lean' } as any)
    const persist = spyOn(sessionService, 'appendSessionMetadata').mockResolvedValue(undefined)
    const setMode = spyOn(conversationService, 'setPermissionMode').mockResolvedValue(true)
    for (const active of [false, true]) {
      spyOn(conversationService, 'hasSession').mockReturnValue(active)
      await handleWebSocket.message(ws, JSON.stringify({ type: 'set_permission_mode', mode: 'plan' }))
      await new Promise(resolve => setTimeout(resolve, 0))
    }
    expect(ws.sent.map(payload => JSON.parse(payload)).filter(message => message.code === 'LEAN_CAPABILITY_UNAVAILABLE')).toHaveLength(2)
    expect(persist).not.toHaveBeenCalled()
    expect(setMode).not.toHaveBeenCalled()
  })

  for (const startupSource of ['user_message', 'prewarm_session', 'control'] as const) {
    it(`applies an inactive permission switch before ${startupSource} startup`, async () => {
      const prewarmFirst = startupSource === 'prewarm_session'
      const sessionId = `inactive-permission-race-${crypto.randomUUID()}`
      const ws = makeClientSocket(sessionId)
      const workDir = process.env.TMPDIR || '/tmp'
      const launchInfo = {
        filePath: `${workDir}/permission-session.jsonl`, projectDir: workDir, workDir,
        transcriptMessageCount: prewarmFirst ? 0 : 4, customTitle: 'Permission fixture',
        permissionMode: 'default', runtimeProviderId: 'deepseek', runtimeModelId: 'deepseek-v4-pro',
      }
      let running = false
      let runtimeMode = 'default'
      let recordedMode = 'default'
      let metadataStarted = false
      let holdPrewarmRead = prewarmFirst
      let releaseMetadata!: () => void
      let releasePrewarm!: () => void
      const pendingMetadata = new Promise<void>(resolve => { releaseMetadata = resolve })
      const pendingPrewarm = new Promise<void>(resolve => { releasePrewarm = resolve })
      const sentModes: string[] = []
      let pendingControl: Promise<void> | undefined

      mockSavedDeepSeekProvider()
      mockMissingProvider()
      spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue({})
      spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Permission fixture')
      spyOn(sessionService, 'getSessionWorkDir').mockResolvedValue(workDir)
      spyOn(sessionService, 'getSessionLaunchInfo').mockImplementation(async () => {
        if (holdPrewarmRead) {
          holdPrewarmRead = false
          await pendingPrewarm
        }
        return { ...launchInfo }
      })
      spyOn(sessionService, 'appendSessionMetadata').mockImplementation(async (_id, metadata) => {
        metadataStarted = true
        await pendingMetadata
        Object.assign(launchInfo, metadata)
      })
      spyOn(conversationService, 'hasSession').mockImplementation(() => running)
      spyOn(conversationService, 'getSessionWorkDir').mockReturnValue(workDir)
      spyOn(conversationService, 'getSessionPermissionMode').mockImplementation(() => recordedMode)
      spyOn(conversationService, 'startSession').mockImplementation(async (_id, _cwd, _url, options) => {
        running = true
        runtimeMode = options?.permissionMode || 'default'
        recordedMode = runtimeMode
      })
      spyOn(conversationService, 'setPermissionMode').mockImplementation(async (_id, mode) => {
        runtimeMode = mode
        return true
      })
      spyOn(conversationService, 'recordSessionPermissionMode').mockImplementation((_id, mode) => {
        recordedMode = mode
        return true
      })
      spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
      spyOn(conversationService, 'onOutput').mockImplementation(() => {})
      spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
      spyOn(conversationService, 'sendMessage').mockImplementation(async () => {
        sentModes.push(runtimeMode)
        return true
      })

      try {
        handleWebSocket.open(ws)
        // Opening a blank tab prewarms it; restoring history waits for the user.
        // Hold the prewarm's first metadata read before it registers startup.
        if (prewarmFirst) handleWebSocket.message(ws, JSON.stringify({ type: 'prewarm_session' }))
        handleWebSocket.message(ws, JSON.stringify({ type: 'set_permission_mode', mode: 'bypassPermissions' }))
        await flushMicrotasks(30)
        expect(metadataStarted).toBe(true)

        if (prewarmFirst) {
          releasePrewarm()
        } else if (startupSource === 'control') {
          pendingControl = ensureCliSessionStartedForControl(sessionId, new URL('http://127.0.0.1:1/api/sessions/control'))
        } else {
          handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Continue with the selected permission mode' }))
        }
        await flushMicrotasks(100)
        const modesBeforePersistence = [...sentModes]
        const runningBeforePersistence = running
        releaseMetadata()
        await flushMicrotasks(100)
        await pendingControl
        expect(ws.sent.map(payload => JSON.parse(payload))).toContainEqual({
          type: 'permission_mode_changed', mode: 'bypassPermissions',
        })
        // Background startup must also honor the mode shown before user input.
        if (startupSource !== 'user_message') {
          handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Use the confirmed permission mode' }))
          await flushMicrotasks(100)
        }
        expect(runningBeforePersistence).toBe(false)
        expect(modesBeforePersistence).toEqual([])
        expect(sentModes).toEqual(['bypassPermissions'])
        expect(runtimeMode).toBe('bypassPermissions')
        expect(ws.sent.map(payload => JSON.parse(payload)).filter(message => message.type === 'error')).toEqual([])
      } finally {
        releasePrewarm()
        releaseMetadata()
        await flushMicrotasks(100)
        await pendingControl
      }
    })
  }

  it.each(['current', 'stopped'])('only a current user turn can take over a withdrawn team startup: %s', async state => {
    const sessionId = `withdrawn-team-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const preparing = deferred()
    const withdraw = deferred()
    let running = false
    const workDir = process.env.TMPDIR || '/tmp'
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    spyOn(sessionService, 'getSessionWorkDir').mockResolvedValue(workDir)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({
      filePath: `${workDir}/fixture.jsonl`, projectDir: workDir, workDir, transcriptMessageCount: 1, customTitle: 'Existing title',
      runtimeProviderId: 'deepseek', runtimeModelId: 'deepseek-v4-pro', permissionMode: 'default',
    })
    spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue({})
    mockSavedDeepSeekProvider()
    mockMissingProvider()
    spyOn(conversationService, 'hasSession').mockImplementation(() => running)
    spyOn(conversationService, 'onOutput').mockImplementation(() => {})
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    const start = spyOn(conversationService, 'startSession').mockImplementation(async () => { running = true })
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    handleWebSocket.open(ws)
    const control = ensureCliSessionStartedForControl(sessionId, new URL('http://127.0.0.1/api/teams/t/plan/approve'), async () => {
      preparing.resolve()
      await withdraw.promise
    })
    try {
      await preparing.promise
      handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Independent input' }))
      await flushMicrotasks(60)
      expect(getSessionTurnState(sessionId)).toBe('running')
      expect(start).not.toHaveBeenCalled()
      if (state === 'stopped') handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    } finally {
      withdraw.resolve()
      await control
      await drainSessionWritesForMigration()
      await flushMicrotasks(100)
    }
    expect(start).toHaveBeenCalledTimes(state === 'current' ? 1 : 0)
    expect(send).toHaveBeenCalledTimes(state === 'current' ? 1 : 0)
  })

  it('starts a control-requested CLI on the local endpoint even when the request came through the phone listener', async () => {
    const sessionId = `control-remote-start-${crypto.randomUUID()}`
    const phoneUrl = new URL('https://phone-tunnel.fixture.test/api/teams/taskboard/plan/approve')
    const sdkUrls: string[] = []
    mockMissingProvider()
    spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue({})
    spyOn(sessionService, 'getSessionWorkDir').mockResolvedValue('/fixture/control-remote-start')
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
    spyOn(conversationService, 'hasSession').mockReturnValue(false)
    spyOn(conversationService, 'onOutput').mockImplementation(() => {})
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    spyOn(conversationService, 'startSession').mockImplementation(async (_id, _cwd, url) => {
      sdkUrls.push(url)
    })

    // Nobody watching: keep the request's own host (desktop calls are local).
    await ensureCliSessionStartedForControl(sessionId, new URL('http://127.0.0.1:3456/api/teams/t/plan/approve'))
    // The phone has the session open while it approves through the tunnel.
    const ws = makeClientSocket(sessionId)
    ;(ws.data as { serverPort: number }).serverPort = 4321
    handleWebSocket.open(ws)
    await ensureCliSessionStartedForControl(sessionId, phoneUrl)

    expect(sdkUrls).toHaveLength(2)
    expect(sdkUrls[0]!.startsWith(`ws://127.0.0.1:3456/sdk/${sessionId}?token=`)).toBe(true)
    expect(sdkUrls[1]!.startsWith(`ws://127.0.0.1:4321/sdk/${sessionId}?token=`)).toBe(true)
  })

  it('gives pet clients only sanitized state and denies privileged client messages', () => {
    const sessionId = `pet-capability-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId, 'pet')
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    const output = mockSessionOutput()
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([{
      requestId: 'pet-hidden-request',
      toolName: 'Read',
      input: { file_path: '/Users/alice/private.txt' },
    }])
    const clearSessionTranscript = spyOn(sessionService, 'clearSessionTranscript')

    handleWebSocket.open(ws)
    output.emit({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'private transcript text' }] },
    })
    output.emit({ type: 'system', subtype: 'status', status: 'compacting' })
    handleWebSocket.message(ws, JSON.stringify({
      type: 'set_permission_mode',
      mode: 'bypassPermissions',
    }))
    handleWebSocket.message(ws, JSON.stringify({ type: 'ping' }))
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: '/clear' }))

    const sent = ws.sent.map((payload) => JSON.parse(payload))
    expect(sent).toContainEqual({ type: 'connected', sessionId })
    expect(sent).toContainEqual({
      type: 'permission_requests_snapshot',
      toolRequestIds: [],
      computerUseRequestIds: [],
      turnActive: false,
    })
    expect(sent).toContainEqual({
      type: 'error',
      message: 'Pet action failed. Open the session for details.',
      code: 'PET_CAPABILITY_DENIED',
    })
    expect(sent).toContainEqual({ type: 'pong' })
    expect(clearSessionTranscript).not.toHaveBeenCalled()
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'permission_request' }))
    expect(JSON.stringify(sent)).not.toContain('/Users/alice/private.txt')
    expect(JSON.stringify(sent)).not.toContain('private transcript text')
  })

  it('keeps only the selected pet session socket active', () => {
    const first = makeClientSocket(`pet-first-${crypto.randomUUID()}`, 'pet')
    const second = makeClientSocket(`pet-second-${crypto.randomUUID()}`, 'pet')

    handleWebSocket.open(first)
    handleWebSocket.open(second)

    expect(first.close).toHaveBeenCalledWith(1000, 'Pet session switched')
    expect(second.close).not.toHaveBeenCalled()
  })

  it('tracks and replays pending Computer Use requests when a client reconnects', async () => {
    const sessionId = `computer-use-reconnect-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    const request = {
      requestId: 'cu-request-1',
      reason: 'Inspect another app',
      apps: [],
      requestedFlags: {},
      screenshotFiltering: 'native' as const,
    }
    const response = {
      granted: [],
      denied: [],
      flags: {
        clipboardRead: false,
        clipboardWrite: false,
        systemKeyCombos: false,
      },
      userConsented: true,
    }

    handleWebSocket.open(first)
    const approval = computerUseApprovalService.requestApproval(sessionId, request)
    expect(computerUseApprovalService.getPendingRequests(sessionId)).toEqual([request])

    handleWebSocket.open(second)

    expect(second.sent.map((payload) => JSON.parse(payload))).toEqual([
      { type: 'connected', sessionId, stopTurnId: null, teamStopApproval: true, inputAttemptIds: true, clearReceipts: true, runtimeRequestIds: true },
      { type: 'input_turn_snapshot', messageUuids: [] },
      {
        type: 'computer_use_permission_request',
        requestId: request.requestId,
        request,
      },
      {
        type: 'permission_requests_snapshot',
        toolRequestIds: [],
        computerUseRequestIds: [request.requestId],
        turnActive: false,
      },
    ])

    expect(computerUseApprovalService.resolveApproval(request.requestId, response)).toBe(true)
    await expect(approval).resolves.toEqual(response)
    expect(computerUseApprovalService.getPendingRequests(sessionId)).toEqual([])
  })

  it('cancels a stopped turn Computer Use request before another renderer reconnects', async () => {
    const sessionId = `computer-use-stop-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    const request = {
      requestId: 'cu-request-stopped',
      reason: 'Inspect another app',
      apps: [],
      requestedFlags: {},
      screenshotFiltering: 'native' as const,
    }
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)

    handleWebSocket.open(first)
    __markActiveTurnForTests(sessionId)
    const approval = computerUseApprovalService.requestApproval(sessionId, request)
    const approvalResult = approval.catch((error: unknown) => error)

    handleWebSocket.message(first, JSON.stringify({ type: 'stop_generation' }))
    handleWebSocket.open(second)

    expect(computerUseApprovalService.getPendingRequests(sessionId)).toEqual([])
    expect(second.sent.map((payload) => JSON.parse(payload))).not.toContainEqual(
      expect.objectContaining({
        type: 'computer_use_permission_request',
        requestId: request.requestId,
      }),
    )
    expect(second.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'permission_requests_snapshot',
      toolRequestIds: [],
      computerUseRequestIds: [],
      turnActive: false,
    })
    expect(first.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'permission_resolved',
      requestId: request.requestId,
      permissionType: 'computer_use',
      allowed: false,
    })
    expect(await approvalResult).toEqual(expect.objectContaining({
      message: 'Desktop session disconnected during Computer Use approval',
    }))
  })

  it('marks a registered pre-send user turn active in the reconnect snapshot', () => {
    const sessionId = `pending-turn-reconnect-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    __registerPendingUserTurnForTests(sessionId)

    handleWebSocket.open(ws)

    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'permission_requests_snapshot',
      toolRequestIds: [],
      computerUseRequestIds: [],
      turnActive: true,
    })
  })

  it('does not revive a stopped turn in the reconnect snapshot', () => {
    const sessionId = `stopped-turn-reconnect-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    handleWebSocket.open(first)
    __markActiveTurnForTests(sessionId)

    handleWebSocket.message(first, JSON.stringify({ type: 'stop_generation' }))
    handleWebSocket.open(second)

    expect(second.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'permission_requests_snapshot',
      toolRequestIds: [],
      computerUseRequestIds: [],
      turnActive: false,
    })
  })

  it('does not revive a stopped turn when reconnect sync follows a queued stop', () => {
    const sessionId = `stopped-turn-sync-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    handleWebSocket.open(ws)
    __markActiveTurnForTests(sessionId)
    ws.sent.length = 0

    // A stop clicked while the renderer socket is reconnecting is queued first;
    // WebSocketManager then sends sync_state immediately after the queue drains.
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))

    expect(ws.sent.map((payload) => JSON.parse(payload))).toEqual([
      { type: 'status', state: 'idle' },
      { type: 'input_turn_snapshot', messageUuids: [] },
      {
        type: 'permission_requests_snapshot',
        toolRequestIds: [],
        computerUseRequestIds: [],
        turnActive: false,
      },
      { type: 'session_state', turnState: 'idle', activeBackgroundTaskIds: [] },
    ])
  })

  it('does not forward late foreground stream output after stop', () => {
    const sessionId = `stopped-turn-late-stream-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    mockTimeout(() => 1)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'sendInterrupt').mockImplementation(() => true)
    const output = mockSessionOutput()

    handleWebSocket.open(ws)
    __markActiveTurnForTests(sessionId)
    ws.sent.length = 0

    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    output.emit({
      type: 'assistant',
      message: {
        content: [
          { type: 'thinking', thinking: 'late whole thinking block' },
          { type: 'text', text: 'late whole answer' },
        ],
      },
    })
    output.emit({
      type: 'stream_event',
      event: { type: 'message_start' },
    })
    output.emit({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'late unique thinking text' },
      },
    })
    output.emit({
      type: 'system',
      subtype: 'status',
      status: null,
    })
    output.emit({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'background-task-1',
      tool_use_id: 'background-tool-1',
      status: 'running',
      summary: 'Background work continues independently',
    })
    output.emit({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      usage: { input_tokens: 12, output_tokens: 3 },
      result: 'Request interrupted by user',
    })
    output.emit({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'late after interrupt result' }] },
    })
    output.emit({
      type: 'system',
      subtype: 'status',
      status: 'compacting',
    })
    handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))

    expect(ws.sent.map((payload) => JSON.parse(payload))).toEqual([
      { type: 'status', state: 'idle' },
      {
        type: 'system_notification',
        subtype: 'task_notification',
        data: {
          type: 'system',
          subtype: 'task_notification',
          task_id: 'background-task-1',
          tool_use_id: 'background-tool-1',
          status: 'running',
          summary: 'Background work continues independently',
        },
      },
      {
        type: 'message_complete',
        usage: { input_tokens: 12, output_tokens: 3 },
      },
      { type: 'input_turn_snapshot', messageUuids: [] },
      {
        type: 'permission_requests_snapshot',
        toolRequestIds: [],
        computerUseRequestIds: [],
        turnActive: false,
      },
      {
        type: 'session_state',
        turnState: 'idle',
        activeBackgroundTaskIds: ['background-task-1'],
      },
    ])
  })

  it('forwards directed Agent output while a foreground admission awaits send acknowledgement', async () => {
    const sessionId = `agent-run-during-admission-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const outputCallbacks = new Set<(cliMsg: any) => void>()
    let resolveSend!: (sent: boolean) => void
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.add(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_sid, callback) => {
      outputCallbacks.delete(callback)
    })
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    spyOn(conversationService, 'sendMessage').mockImplementation(
      () => new Promise<boolean>((resolve) => {
        resolveSend = resolve
      }),
    )

    handleWebSocket.open(ws)
    ws.sent.length = 0
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: 'Start another foreground turn',
    }))
    await flushMicrotasks(30)

    const directedDelta = {
      type: 'system',
      subtype: 'agent_run_message',
      run_agent_id: 'background-physical-agent',
      stream_id: 'background-invocation',
      target_agent_id: 'background-logical-agent',
      event_kind: 'message',
      message: {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'background is still live' },
        },
      },
    }
    for (const callback of [...outputCallbacks]) callback(directedDelta)

    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'agent_run_event',
      runAgentId: 'background-physical-agent',
      streamId: 'background-invocation',
      targetAgentId: 'background-logical-agent',
      event: { type: 'content_delta', text: 'background is still live' },
    })

    resolveSend(true)
    await flushMicrotasks(30)
  })

  it('lets directed Agent terminals through the stop fence after suppressing late content', () => {
    const sessionId = `agent-run-terminal-after-stop-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    mockTimeout(() => 1)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    const output = mockSessionOutput()

    handleWebSocket.open(ws)
    __markActiveTurnForTests(sessionId)
    ws.sent.length = 0
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))

    const route = {
      type: 'system',
      subtype: 'agent_run_message',
      run_agent_id: 'stopped-physical-agent',
      target_agent_id: 'stopped-logical-agent',
    }
    output.emit({
      ...route,
      stream_id: 'stopped-content-invocation',
      event_kind: 'message',
      message: {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'must stay hidden after stop' },
        },
      },
    })
    output.emit({
      ...route,
      stream_id: 'stopped-content-invocation',
      event_kind: 'complete',
    })
    output.emit({
      ...route,
      stream_id: 'stopped-error-invocation',
      event_kind: 'error',
      error: 'stopped child settled with an error',
    })

    const sent = ws.sent.map((payload) => JSON.parse(payload))
    expect(sent).not.toContainEqual(expect.objectContaining({
      type: 'agent_run_event',
      event: { type: 'content_delta', text: 'must stay hidden after stop' },
    }))
    expect(sent).toContainEqual({
      type: 'agent_run_event',
      runAgentId: 'stopped-physical-agent',
      streamId: 'stopped-content-invocation',
      targetAgentId: 'stopped-logical-agent',
      event: { type: 'status', state: 'idle' },
    })
    expect(sent).toContainEqual({
      type: 'agent_run_event',
      runAgentId: 'stopped-physical-agent',
      streamId: 'stopped-error-invocation',
      targetAgentId: 'stopped-logical-agent',
      event: {
        type: 'error',
        message: 'stopped child settled with an error',
        code: 'AGENT_RUN_ERROR',
      },
    })
  })

  it.each(['stream only', 'buffered assistant', 'deferred input', 'directed agent'])('delivers one tool completion per eligible subscriber with %s', mode => {
    const sessionId = crypto.randomUUID()
    const sdk = makeSdkSocket(sessionId, 'fixture')
    const pet = makeClientSocket(sessionId, 'pet')
    const clients = [makeClientSocket(sessionId), makeClientSocket(sessionId)]
    const sessions = (conversationService as unknown as { sessions: Map<string, object> }).sessions
    const directed = mode === 'directed agent'
    const emit = (frame: object) => {
      const output = directed ? {
        type: 'system', subtype: 'agent_run_message', event_kind: 'message', message: frame,
        run_agent_id: 'agent', stream_id: 'agent-stream', target_agent_id: 'target',
      } : frame
      handleWebSocket.message(sdk, JSON.stringify(output))
    }
    const stream = (event: object) => emit({ type: 'stream_event', event })
    const tool = { type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: 'fixture.txt' } }
    const message = mode === 'stream only' ? undefined : { id: 'msg-1' }
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
    sessions.set(sessionId, {
      sdkToken: 'fixture', sdkMessages: [], outputCallbacks: [], pendingPermissionRequests: new Map(),
    })
    try {
      // The first listener cannot receive tool data or consume it on behalf of the others.
      for (const ws of [pet, ...clients]) handleWebSocket.open(ws)
      stream({ type: 'message_start', message })
      stream({ type: 'content_block_start', index: 0, content_block: { ...tool, input: {} } })
      const fragments = mode === 'deferred input' ? ['{"file_path":'] : ['{"file_path":', '"fixture.txt"}']
      for (const fragment of fragments) {
        stream({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: fragment } })
      }
      stream({ type: 'content_block_stop', index: 0 })
      if (message) emit({ type: 'assistant', uuid: 'entry-1', message: { ...message, content: [tool] } })

      for (const ws of clients) {
        const sent = ws.sent.map(raw => JSON.parse(raw))
        const frames = directed
          ? sent.filter(frame => frame.type === 'agent_run_event' && frame.streamId === 'agent-stream').map(frame => frame.event)
          : sent
        expect(frames.filter(frame => frame.toolInput).map(frame => frame.toolInput)).toEqual(fragments)
        expect(frames.filter(frame => frame.type === 'tool_use_complete')).toEqual([
          expect.objectContaining({ toolName: tool.name, toolUseId: tool.id, input: tool.input }),
        ])
      }
      expect(pet.sent.join('')).not.toContain(tool.id)
    } finally {
      sessions.delete(sessionId)
    }
  })

  it('expires a shared translation before a retained CLI frame is delivered again', async () => {
    const sessionId = crypto.randomUUID()
    const clients = [makeClientSocket(sessionId), makeClientSocket(sessionId)]
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    const output = spyOn(conversationService, 'onOutput').mockImplementation(() => {})
    for (const client of clients) handleWebSocket.open(client)

    const delta = { type: 'text_delta', text: 'first' }
    const frame = { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta } }
    const deliver = () => {
      for (const [, listener] of output.mock.calls) listener(frame)
    }
    deliver()
    await Promise.resolve()
    delta.text = 'next'
    deliver()

    for (const client of clients) {
      const deltas = client.sent.map(raw => JSON.parse(raw)).filter(message => message.type === 'content_delta')
      expect(deltas.map(message => message.text)).toEqual(['first', 'next'])
    }
  })

  it('suppresses an interrupted result for every client bound to the stopped session', () => {
    const sessionId = `stopped-turn-multi-client-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    const outputCallbacks: Array<(cliMsg: any) => void> = []
    mockTimeout(() => 1)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'sendInterrupt').mockImplementation(() => true)
    spyOn(conversationService, 'onOutput').mockImplementation((_sessionId, callback) => {
      outputCallbacks.push(callback)
    })

    handleWebSocket.open(first)
    handleWebSocket.open(second)
    __markActiveTurnForTests(sessionId)
    first.sent.length = 0
    second.sent.length = 0

    handleWebSocket.message(first, JSON.stringify({ type: 'stop_generation' }))
    for (const callback of outputCallbacks) {
      callback({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        result: 'Request interrupted by user',
      })
    }

    expect(first.sent.map((payload) => JSON.parse(payload))).toEqual([
      { type: 'status', state: 'idle' },
      { type: 'message_complete', usage: { input_tokens: 0, output_tokens: 0 } },
    ])
    expect(second.sent.map((payload) => JSON.parse(payload))).toEqual([
      { type: 'status', state: 'idle' },
      { type: 'message_complete', usage: { input_tokens: 0, output_tokens: 0 } },
    ])
  })

  it('keeps late stopped-turn output fenced after rejecting /clear arguments', () => {
    const sessionId = `stopped-turn-invalid-clear-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    mockTimeout(() => 1)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'sendInterrupt').mockImplementation(() => true)
    const output = mockSessionOutput()

    handleWebSocket.open(ws)
    __markActiveTurnForTests(sessionId)
    ws.sent.length = 0

    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: '/clear unexpected',
    }))
    output.emit({
      type: 'assistant',
      message: { content: [{ type: 'thinking', thinking: 'late stopped-turn output' }] },
    })

    expect(ws.sent.map((payload) => JSON.parse(payload))).toEqual([
      { type: 'status', state: 'idle' },
      {
        type: 'error',
        message: 'The /clear command does not accept arguments.',
        code: 'INVALID_SLASH_COMMAND_ARGS',
      },
      { type: 'status', state: 'idle' },
    ])
  })

  it('reports a committed replacement active before its replay reaches the server', async () => {
    const sessionId = `replacement-turn-reconnect-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    mockTimeout(() => 1)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'onOutput').mockImplementation(() => {})
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    spyOn(conversationService, 'sendMessage').mockImplementation(
      async (_sid, _content, _attachments, options) => {
        options?.onCommitted?.()
        return true
      },
    )

    handleWebSocket.open(first)
    __markActiveTurnForTests(sessionId)
    handleWebSocket.message(first, JSON.stringify({ type: 'stop_generation' }))
    handleWebSocket.message(first, JSON.stringify({
      type: 'user_message',
      content: 'Replacement committed before replay',
    }))
    await flushMicrotasks(30)
    handleWebSocket.open(second)

    expect(second.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'permission_requests_snapshot',
      toolRequestIds: [],
      computerUseRequestIds: [],
      turnActive: true,
    })
  })

  it('does not let a stopped turn fallback kill a replacement turn', () => {
    const sessionId = `stopped-turn-replaced-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const setTimeoutSpy = mockTimeout(() => 1)
    const sendInterrupt = spyOn(conversationService, 'sendInterrupt').mockReturnValue(false)
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    __markActiveTurnForTests(sessionId)

    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))

    expect(sendInterrupt).toHaveBeenCalledWith(sessionId)
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 3_000)
    const expireForceKill = setTimeoutSpy.mock.calls[0]?.[0]

    __registerPendingUserTurnForTests(sessionId)
    expireForceKill?.()

    expect(stopSession).not.toHaveBeenCalled()
  })

  it('does not turn background task lifecycle into foreground activity after the user turn ends', () => {
    const sessionId = `background-task-foreground-state-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const outputCallbacks: Array<(cliMsg: any) => void> = []
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.push(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})

    handleWebSocket.open(ws)
    ws.sent.length = 0

    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'task_started',
      task_id: 'agent-task-1',
      tool_use_id: 'agent-tool-1',
      description: 'Verify the todo app',
      task_type: 'local_agent',
    })
    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'task_progress',
      task_id: 'agent-task-1',
      tool_use_id: 'agent-tool-1',
      summary: 'Running Playwright checks',
      task_type: 'local_agent',
    })

    const idleMessages = ws.sent.map((payload) => JSON.parse(payload))
    expect(idleMessages).toContainEqual(expect.objectContaining({
      type: 'system_notification',
      subtype: 'task_started',
    }))
    expect(idleMessages).toContainEqual(expect.objectContaining({
      type: 'system_notification',
      subtype: 'task_progress',
    }))
    expect(idleMessages).not.toContainEqual(expect.objectContaining({
      type: 'status',
      state: 'tool_executing',
    }))

    handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'session_state',
      turnState: 'idle',
      activeBackgroundTaskIds: ['agent-task-1'],
    })

    __markActiveTurnForTests(sessionId)
    ws.sent.length = 0
    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'task_progress',
      task_id: 'agent-task-1',
      tool_use_id: 'agent-tool-1',
      summary: 'Foreground turn is waiting for the task',
      task_type: 'local_agent',
    })

    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'status',
      state: 'tool_executing',
      verb: 'Foreground turn is waiting for the task',
    })
    handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'session_state',
      turnState: 'running',
      activeBackgroundTaskIds: ['agent-task-1'],
    })

    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'agent-task-1',
      tool_use_id: 'agent-tool-1',
      status: 'completed',
      summary: 'Playwright checks passed',
      task_type: 'local_agent',
    })
    ws.sent.length = 0
    handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'session_state',
      turnState: 'running',
      activeBackgroundTaskIds: [],
    })
  })

  it('keeps owned member lifecycle out of the live root turn', async () => {
    const sessionId = `owned-member-lifecycle-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const outputCallbacks: Array<(cliMsg: any) => void> = []
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.push(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    spyOn(sessionService, 'appendSessionTaskNotification').mockResolvedValue()

    handleWebSocket.open(ws)
    __markActiveTurnForTests(sessionId)
    ws.sent.length = 0

    const ownedLifecycle = [
      {
        subtype: 'task_started',
        description: 'Member analysis',
      },
      {
        subtype: 'task_progress',
        summary: 'Inspecting providers',
      },
      {
        subtype: 'task_notification',
        status: 'completed',
        summary: 'Provider analysis complete',
      },
    ]
    for (const event of ownedLifecycle) {
      outputCallbacks[0]?.({
        type: 'system',
        task_id: 'member-agent-task',
        tool_use_id: 'member-agent-tool',
        task_type: 'local_agent',
        owner_agent_id: 'provider-analyzer',
        ...event,
      })
    }
    await flushMicrotasks()

    const messages = ws.sent.map((payload) => JSON.parse(payload))
    expect(messages.map(({ type, subtype }) => ({ type, subtype }))).toEqual([
      { type: 'system_notification', subtype: 'task_started' },
      { type: 'system_notification', subtype: 'task_progress' },
      { type: 'system_notification', subtype: 'task_notification' },
    ])
    expect(messages).toEqual(messages.map((message) => expect.objectContaining({
      data: expect.objectContaining({ owner_agent_id: 'provider-analyzer' }),
    })))
    expect(messages).not.toContainEqual(expect.objectContaining({ type: 'user_message' }))
    expect(messages).not.toContainEqual(expect.objectContaining({
      type: 'status',
      state: 'tool_executing',
    }))
  })

  it('stops every active Agent task when generation is stopped', async () => {
    const sessionId = `stop-agent-fanout-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const outputCallbacks: Array<(cliMsg: any) => void> = []
    mockTimeout(() => 1)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.push(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    const sendInterrupt = spyOn(conversationService, 'sendInterrupt').mockImplementation(() => true)
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    const append = spyOn(sessionService, 'appendSessionTaskNotification').mockResolvedValue()
    const requestControl = spyOn(conversationService, 'requestControl').mockImplementation(
      async (_sessionId, request) => {
        if (request.task_id === 'agent-task-2') {
          throw new Error('Agent stop failed')
        }
        return {}
      },
    )
    const archiveRemoteSession = spyOn(teleportApi, 'archiveRemoteSession').mockResolvedValue()

    handleWebSocket.open(ws)
    __markActiveTurnForTests(sessionId)
    for (const [taskId, taskType] of [
      ['agent-task-1', 'local_agent'],
      ['agent-task-2', 'local_agent'],
      ['agent-task-3', 'remote_agent'],
      ['agent-task-4', 'local_agent'],
    ] as const) {
      outputCallbacks[0]?.({
        type: 'system',
        subtype: 'task_started',
        task_id: taskId,
        tool_use_id: `tool-${taskId}`,
        description: taskId,
        task_type: taskType,
        ...(taskType === 'remote_agent'
          ? { remote_session_id: 'remote-session-agent-task-3' }
          : {}),
      })
    }
    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'task_started',
      task_id: 'bash-collateral-task',
      tool_use_id: 'bash-collateral-tool',
      description: 'Shell work sharing the Agent runtime',
      task_type: 'local_bash',
    })
    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'task_started',
      task_id: 'provider-analyzer-teammate',
      tool_use_id: 'provider-analyzer-teammate-tool',
      description: 'Provider analyzer teammate',
      task_type: 'in_process_teammate',
      owner_agent_id: 'provider-analyzer',
    })
    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'provider-analyzer-teammate',
      tool_use_id: 'provider-analyzer-teammate-tool',
      description: 'Provider analyzer teammate still running',
      task_type: 'in_process_teammate',
      status: 'running',
    })

    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    await flushMicrotasks()

    expect(sendInterrupt).toHaveBeenCalledWith(sessionId)
    expect(requestControl).toHaveBeenCalledTimes(6)
    for (const taskId of [
      'agent-task-1',
      'agent-task-2',
      'agent-task-3',
      'agent-task-4',
    ]) {
      expect(requestControl).toHaveBeenCalledWith(sessionId, {
        subtype: 'stop_task',
        task_id: taskId,
      }, 3_000)
    }
    // A user Stop also reaps the non-Agent tasks sharing the runtime, so their
    // shell processes are actually asked to stop rather than only being
    // bookended when the runtime happens to exit.
    for (const taskId of ['bash-collateral-task', 'provider-analyzer-teammate']) {
      expect(requestControl).toHaveBeenCalledWith(sessionId, {
        subtype: 'stop_task',
        task_id: taskId,
      })
    }
    expect(archiveRemoteSession).toHaveBeenCalledWith(
      'remote-session-agent-task-3',
      { timeoutMs: 1_500 },
    )
    expect(stopSession).toHaveBeenCalledWith(sessionId)
    expect(append).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      taskId: 'agent-task-2',
      status: 'stopped',
    }))
    expect(append).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      taskId: 'bash-collateral-task',
      toolUseId: 'bash-collateral-tool',
      status: 'failed',
    }))
    expect(append).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      taskId: 'provider-analyzer-teammate',
      toolUseId: 'provider-analyzer-teammate-tool',
      ownerAgentId: 'provider-analyzer',
      status: 'failed',
    }))
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'system_notification',
      subtype: 'task_notification',
      data: expect.objectContaining({
        task_id: 'agent-task-2',
        status: 'stopped',
      }),
    })
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'system_notification',
      subtype: 'task_notification',
      data: expect.objectContaining({
        task_id: 'bash-collateral-task',
        status: 'failed',
      }),
    })
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'system_notification',
      subtype: 'task_notification',
      data: expect.objectContaining({
        task_id: 'provider-analyzer-teammate',
        owner_agent_id: 'provider-analyzer',
        status: 'failed',
      }),
    })

    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'bash-collateral-task',
      tool_use_id: 'bash-collateral-tool',
      task_type: 'local_bash',
      status: 'stopped',
    })
    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'task_started',
      task_id: 'late-bash-after-force-kill',
      tool_use_id: 'late-bash-after-force-kill-tool',
      description: 'Late Bash event drained after runtime exit',
      task_type: 'local_bash',
    })
    await flushMicrotasks()

    expect(append.mock.calls.filter(([, notification]) =>
      notification.taskId === 'bash-collateral-task')).toHaveLength(1)
    expect(append).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      taskId: 'late-bash-after-force-kill',
      status: 'failed',
    }))
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'system_notification',
      subtype: 'task_notification',
      data: expect.objectContaining({
        task_id: 'late-bash-after-force-kill',
        status: 'failed',
      }),
    })
  })

  it('bulk-stops non-Agent background tasks on user Stop', async () => {
    const sessionId = `stop-agent-filter-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const outputCallbacks: Array<(cliMsg: any) => void> = []
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.push(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    const requestControl = spyOn(conversationService, 'requestControl').mockResolvedValue({})

    handleWebSocket.open(ws)
    for (const [taskId, taskType] of [
      ['agent-task-1', 'local_agent'],
      ['bash-task-1', 'local_bash'],
      ['dream-task-1', 'dream'],
    ] as const) {
      outputCallbacks[0]?.({
        type: 'system',
        subtype: 'task_started',
        task_id: taskId,
        tool_use_id: `tool-${taskId}`,
        description: taskId,
        task_type: taskType,
      })
    }

    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    await Promise.resolve()

    // A user Stop ends the whole session: the Agent task is stopped through the
    // Agent finalization path (with its 3s control timeout), and the non-Agent
    // shell/dream tasks are reaped through the same control channel without one.
    expect(requestControl.mock.calls).toEqual([
      [sessionId, { subtype: 'stop_task', task_id: 'agent-task-1' }, 3_000],
      [sessionId, { subtype: 'stop_task', task_id: 'bash-task-1' }],
      [sessionId, { subtype: 'stop_task', task_id: 'dream-task-1' }],
    ])
    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'task_progress',
      task_id: 'agent-task-1',
      task_type: 'local_agent',
      description: 'Late stopped Agent progress',
    })
    outputCallbacks[0]?.({
      type: 'control_request',
      request_id: 'agent-permission-after-agent-stop',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        agent_id: 'agent-task-1',
        input: { command: 'echo stale-agent' },
      },
    })
    outputCallbacks[0]?.({
      type: 'control_request',
      request_id: 'non-agent-permission-after-agent-stop',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        input: { command: 'echo still-running' },
      },
    })
    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'task_started',
      task_id: 'late-bash-after-stop',
      task_type: 'local_bash',
      description: 'Independent Bash remains visible',
    })
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'permission_request',
      requestId: 'non-agent-permission-after-agent-stop',
      toolName: 'Bash',
      toolUseId: undefined,
      input: { command: 'echo still-running' },
      description: undefined,
    })
    expect(ws.sent.map((payload) => JSON.parse(payload))).not.toContainEqual(
      expect.objectContaining({
        type: 'permission_request',
        requestId: 'agent-permission-after-agent-stop',
      }),
    )
    expect(ws.sent.map((payload) => JSON.parse(payload))).not.toContainEqual(
      expect.objectContaining({
        type: 'status',
        state: 'tool_executing',
        verb: 'Late stopped Agent progress',
      }),
    )
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'system_notification',
      subtype: 'task_started',
      message: 'Independent Bash remains visible',
      data: expect.objectContaining({
        task_id: 'late-bash-after-stop',
        task_type: 'local_bash',
      }),
    })
    expect(ws.sent.map((payload) => JSON.parse(payload))).not.toContainEqual({
      type: 'status',
      state: 'tool_executing',
      verb: 'Independent Bash remains visible',
    })
  })

  it('stops active Agent tasks after the main turn has already settled', async () => {
    const sessionId = `stop-agent-after-turn-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const outputCallbacks: Array<(cliMsg: any) => void> = []
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.push(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    const sendInterrupt = spyOn(conversationService, 'sendInterrupt').mockImplementation(() => true)
    const requestControl = spyOn(conversationService, 'requestControl').mockResolvedValue({})

    handleWebSocket.open(ws)
    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'task_started',
      task_id: 'agent-task-after-turn',
      tool_use_id: 'agent-tool-after-turn',
      description: 'Continue after the main turn',
      task_type: 'local_agent',
    })

    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    await Promise.resolve()

    // Stop also revokes process teammates which are not local Agent tasks.
    expect(sendInterrupt).toHaveBeenCalledWith(sessionId)
    expect(requestControl).toHaveBeenCalledWith(sessionId, {
      subtype: 'stop_task',
      task_id: 'agent-task-after-turn',
    }, 3_000)
  })

  it('does not stop Agent tasks that already emitted a terminal status', async () => {
    const sessionId = `stop-agent-terminal-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const outputCallbacks: Array<(cliMsg: any) => void> = []
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.push(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    const requestControl = spyOn(conversationService, 'requestControl').mockResolvedValue({})

    handleWebSocket.open(ws)
    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'task_started',
      task_id: 'agent-task-completed',
      tool_use_id: 'agent-tool-completed',
      description: 'Already complete',
      task_type: 'local_agent',
    })
    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'agent-task-completed',
      status: 'completed',
    })

    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    await Promise.resolve()

    expect(requestControl).not.toHaveBeenCalled()
  })

  it('persists an authoritative stopped bookend when the CLI exited before Stop', async () => {
    const sessionId = `stop-agent-after-exit-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    let cliRunning = true
    const persistence = deferred()
    spyOn(conversationService, 'hasSession').mockImplementation(() => cliRunning)
    const output = mockSessionOutput()
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    const requestControl = spyOn(conversationService, 'requestControl').mockRejectedValue(
      new Error('CLI session is not running'),
    )
    const append = spyOn(sessionService, 'appendSessionTaskNotification').mockReturnValue(persistence.promise)

    handleWebSocket.open(ws)
    output.emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'agent-task-after-exit',
      tool_use_id: 'agent-tool-after-exit',
      description: 'Review runtime failures',
      task_type: 'local_agent',
    })
    cliRunning = false
    output.emit({
      type: 'result',
      subtype: 'error',
      is_error: true,
      result: 'CLI process exited unexpectedly (code 1): API unavailable',
      usage: { input_tokens: 0, output_tokens: 0 },
    })
    ws.sent.length = 0

    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    await Promise.resolve()

    expect(requestControl).not.toHaveBeenCalled()
    expect(append).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      taskId: 'agent-task-after-exit',
      toolUseId: 'agent-tool-after-exit',
      status: 'stopped',
    }))
    expect(ws.sent.map((payload) => JSON.parse(payload))).not.toContainEqual(
      expect.objectContaining({
        type: 'system_notification',
        subtype: 'task_notification',
      }),
    )

    persistence.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'system_notification',
      subtype: 'task_notification',
      data: expect.objectContaining({
        task_id: 'agent-task-after-exit',
        tool_use_id: 'agent-tool-after-exit',
        task_type: 'local_agent',
        description: 'Review runtime failures',
        status: 'stopped',
      }),
    })
    expect(ws.sent.map((payload) => JSON.parse(payload))).not.toContainEqual(
      expect.objectContaining({ type: 'background_task_stop_failed' }),
    )
  })

  it('bounds persistence retries and keeps a synthetic Agent stop retryable', async () => {
    const sessionId = `stop-agent-persistence-retry-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    let cliRunning = true
    spyOn(conversationService, 'hasSession').mockImplementation(() => cliRunning)
    const output = mockSessionOutput()
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    const append = spyOn(sessionService, 'appendSessionTaskNotification')
      .mockRejectedValueOnce(new Error('transcript unavailable'))
      .mockRejectedValueOnce(new Error('transcript unavailable'))
      .mockRejectedValueOnce(new Error('transcript unavailable'))
      .mockResolvedValue()
    spyOn(console, 'warn').mockImplementation(() => {})

    handleWebSocket.open(ws)
    output.emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'agent-task-persistence-retry',
      tool_use_id: 'agent-tool-persistence-retry',
      description: 'Retry durable stop',
      task_type: 'local_agent',
    })
    cliRunning = false
    ws.sent.length = 0

    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    await flushMicrotasks()

    expect(append).toHaveBeenCalledTimes(3)
    expect(ws.sent.map((payload) => JSON.parse(payload))).not.toContainEqual(
      expect.objectContaining({
        type: 'system_notification',
        subtype: 'task_notification',
      }),
    )
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'background_task_stop_failed',
      taskId: 'agent-task-persistence-retry',
      message: 'Agent stopped, but its terminal state could not be saved',
    })

    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    await flushMicrotasks()

    expect(append).toHaveBeenCalledTimes(4)
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'system_notification',
      subtype: 'task_notification',
      data: expect.objectContaining({
        task_id: 'agent-task-persistence-retry',
        status: 'stopped',
      }),
    })
  })

  it('times out a hung stopped bookend without pinning Agent finalization', async () => {
    const sessionId = `stop-agent-persistence-timeout-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    let cliRunning = true
    const setTimeoutSpy = mockTimeout(() => 789)
    spyOn(conversationService, 'hasSession').mockImplementation(() => cliRunning)
    const output = mockSessionOutput()
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    const append = spyOn(sessionService, 'appendSessionTaskNotification').mockImplementation(
      () => new Promise<void>(() => {}),
    )
    spyOn(console, 'warn').mockImplementation(() => {})

    handleWebSocket.open(ws)
    output.emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'agent-task-persistence-timeout',
      tool_use_id: 'agent-tool-persistence-timeout',
      description: 'Bound a hung transcript write',
      task_type: 'local_agent',
    })
    cliRunning = false
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))

    for (let attempt = 0; attempt < 3; attempt++) {
      await flushMicrotasks(30)
      expect(append).toHaveBeenCalledTimes(attempt + 1)
      const persistenceTimeouts = setTimeoutSpy.mock.calls.filter((call) => call[1] === 1_000)
      expect(persistenceTimeouts).toHaveLength(attempt + 1)
      const timeout = persistenceTimeouts[attempt]?.[0]
      expect(timeout).toBeTypeOf('function')
      timeout?.()
    }
    await flushMicrotasks(30)

    expect(append).toHaveBeenCalledTimes(3)
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'background_task_stop_failed',
      taskId: 'agent-task-persistence-timeout',
      message: 'Agent stopped, but its terminal state could not be saved',
    })
    expect(setTimeoutSpy.mock.calls.some((call) => call[1] === 250)).toBe(true)
  })

  it('does not let failed stop finalization pin a disconnected CLI', async () => {
    const sessionId = `stop-agent-finalization-disconnect-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    let cliRunning = true
    const setTimeoutSpy = mockTimeout(() => 456)
    spyOn(conversationService, 'hasSession').mockImplementation(() => cliRunning)
    const output = mockSessionOutput()
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    spyOn(sessionService, 'appendSessionTaskNotification').mockRejectedValue(
      new Error('transcript unavailable'),
    )
    spyOn(console, 'warn').mockImplementation(() => {})
    __setDisconnectGraceMsForTests(1_234)

    handleWebSocket.open(first)
    output.emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'agent-task-finalization-disconnect',
      tool_use_id: 'agent-tool-finalization-disconnect',
      description: 'Stop before renderer disconnects',
      task_type: 'local_agent',
    })
    cliRunning = false
    handleWebSocket.message(first, JSON.stringify({ type: 'stop_generation' }))
    await flushMicrotasks()

    expect(first.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'background_task_stop_failed',
      taskId: 'agent-task-finalization-disconnect',
      message: 'Agent stopped, but its terminal state could not be saved',
    })

    setTimeoutSpy.mockClear()
    handleWebSocket.close(first, 1006, 'renderer closed after stop failure')
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1)
    expect(setTimeoutSpy.mock.calls[0]?.[1]).toBe(1_234)

    second.sent.length = 0
    handleWebSocket.open(second)
    expect(second.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'background_task_stop_failed',
      taskId: 'agent-task-finalization-disconnect',
      message: 'Agent stopped, but its terminal state could not be saved',
    })
  })

  it('keeps a failed remote archive retryable after disconnected CLI cleanup', async () => {
    const sessionId = `stop-agent-archive-reconnect-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    let cliRunning = true
    let nextTimerId = 1
    const setTimeoutSpy = mockTimeout(() => nextTimerId++)
    spyOn(conversationService, 'hasSession').mockImplementation(() => cliRunning)
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {
      cliRunning = false
    })
    const output = mockSessionOutput()
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    spyOn(conversationService, 'requestControl').mockResolvedValue({})
    const archiveRemoteSession = spyOn(teleportApi, 'archiveRemoteSession')
      .mockRejectedValueOnce(new Error('remote archive unavailable'))
      .mockResolvedValue()
    const append = spyOn(sessionService, 'appendSessionTaskNotification').mockResolvedValue()
    spyOn(console, 'warn').mockImplementation(() => {})
    __setDisconnectGraceMsForTests(1_234)

    handleWebSocket.open(first)
    output.emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'remote-agent-archive-reconnect',
      tool_use_id: 'remote-agent-archive-reconnect-tool',
      description: 'Retry remote archive after reconnect',
      task_type: 'remote_agent',
      remote_session_id: 'remote-session-archive-reconnect',
    })
    handleWebSocket.message(first, JSON.stringify({ type: 'stop_generation' }))
    await flushMicrotasks()

    expect(first.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'background_task_stop_failed',
      taskId: 'remote-agent-archive-reconnect',
      message: 'remote archive unavailable',
    })

    handleWebSocket.close(first, 1006, 'renderer closed after archive failure')
    const expireDisconnectGrace = setTimeoutSpy.mock.calls.find((call) => call[1] === 1_234)?.[0]
    expect(expireDisconnectGrace).toBeTypeOf('function')
    expireDisconnectGrace?.()
    expect(stopSession).toHaveBeenCalledWith(sessionId)

    handleWebSocket.open(second)
    expect(second.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'background_task_stop_failed',
      taskId: 'remote-agent-archive-reconnect',
      message: 'remote archive unavailable',
    })

    second.sent.length = 0
    handleWebSocket.message(second, JSON.stringify({ type: 'stop_generation' }))
    await flushMicrotasks()

    expect(archiveRemoteSession).toHaveBeenNthCalledWith(
      2,
      'remote-session-archive-reconnect',
      { timeoutMs: 1_500 },
    )
    expect(append).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      taskId: 'remote-agent-archive-reconnect',
      status: 'stopped',
    }))
    expect(second.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'system_notification',
      subtype: 'task_notification',
      data: expect.objectContaining({
        task_id: 'remote-agent-archive-reconnect',
        status: 'stopped',
      }),
    })
  })

  it('closes stopped Agent activity when the CLI exit result arrives after Stop', async () => {
    const sessionId = `stop-agent-runtime-exit-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    let cliRunning = true
    spyOn(conversationService, 'hasSession').mockImplementation(() => cliRunning)
    const output = mockSessionOutput()
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    spyOn(conversationService, 'requestControl').mockImplementation(
      () => new Promise<Record<string, unknown>>(() => {}),
    )
    const append = spyOn(sessionService, 'appendSessionTaskNotification').mockResolvedValue()
    const archiveRemoteSession = spyOn(teleportApi, 'archiveRemoteSession').mockResolvedValue()

    handleWebSocket.open(ws)
    output.emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'agent-task-runtime-exit',
      tool_use_id: 'agent-tool-runtime-exit',
      description: 'Review provider failures',
      task_type: 'remote_agent',
      remote_session_id: 'remote-session-runtime-exit',
    })
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    cliRunning = false
    output.emit({
      type: 'result',
      subtype: 'error',
      is_error: true,
      result: 'CLI process exited unexpectedly (code 1): provider failed',
      usage: { input_tokens: 0, output_tokens: 0 },
    })
    await flushMicrotasks()

    expect(append).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      taskId: 'agent-task-runtime-exit',
      toolUseId: 'agent-tool-runtime-exit',
      status: 'stopped',
    }))
    expect(archiveRemoteSession).toHaveBeenCalledWith(
      'remote-session-runtime-exit',
      { timeoutMs: 1_500 },
    )
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'system_notification',
      subtype: 'task_notification',
      data: expect.objectContaining({
        task_id: 'agent-task-runtime-exit',
        tool_use_id: 'agent-tool-runtime-exit',
        status: 'stopped',
      }),
    })
  })

  it('automatically retries a confirmed local stop until remote archive succeeds', async () => {
    const sessionId = `stop-agent-archive-failed-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const setTimeoutSpy = mockTimeout(() => 1)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    const output = mockSessionOutput()
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    const requestControl = spyOn(conversationService, 'requestControl').mockImplementation(
      async () => {
        output.emit({
          type: 'system',
          subtype: 'task_notification',
          task_id: 'remote-agent-archive-failed',
          tool_use_id: 'remote-agent-archive-failed-tool',
          task_type: 'remote_agent',
          status: 'stopped',
        })
        return {}
      },
    )
    const archiveRemoteSession = spyOn(teleportApi, 'archiveRemoteSession')
      .mockRejectedValueOnce(new Error('archive request timed out'))
      .mockResolvedValue()
    const append = spyOn(sessionService, 'appendSessionTaskNotification').mockResolvedValue()
    spyOn(console, 'warn').mockImplementation(() => {})

    handleWebSocket.open(ws)
    output.emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'remote-agent-archive-failed',
      tool_use_id: 'remote-agent-archive-failed-tool',
      description: 'Remote review with failed archive',
      task_type: 'remote_agent',
      remote_session_id: 'remote-session-archive-failed',
    })
    ws.sent.length = 0

    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    await flushMicrotasks()

    expect(requestControl).toHaveBeenCalledWith(sessionId, {
      subtype: 'stop_task',
      task_id: 'remote-agent-archive-failed',
    }, 3_000)
    expect(append).not.toHaveBeenCalled()
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'background_task_stop_failed',
      taskId: 'remote-agent-archive-failed',
      message: 'archive request timed out',
    })
    expect(ws.sent.map((payload) => JSON.parse(payload))).not.toContainEqual({
      type: 'system_notification',
      subtype: 'task_notification',
      data: expect.objectContaining({
        task_id: 'remote-agent-archive-failed',
        status: 'stopped',
      }),
    })
    const expireForceKill = setTimeoutSpy.mock.calls[0]?.[0]
    expireForceKill?.()
    expect(stopSession).not.toHaveBeenCalled()

    const retryFinalization = setTimeoutSpy.mock.calls.find((call) => call[1] === 250)?.[0]
    expect(retryFinalization).toBeTypeOf('function')
    retryFinalization?.()
    await flushMicrotasks()

    expect(requestControl).toHaveBeenCalledTimes(1)
    expect(archiveRemoteSession).toHaveBeenCalledTimes(2)
    expect(append).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      taskId: 'remote-agent-archive-failed',
      status: 'stopped',
    }))
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'system_notification',
      subtype: 'task_notification',
      data: expect.objectContaining({
        task_id: 'remote-agent-archive-failed',
        status: 'stopped',
      }),
    })
  })

  it('routes an asynchronous Agent stop failure away from a disconnected socket', async () => {
    const sessionId = `stop-agent-replacement-client-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    const outputCallbacks: Array<(cliMsg: any) => void> = []
    let rejectArchive: ((reason?: unknown) => void) | undefined
    mockTimeout(() => 1)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.push(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    spyOn(conversationService, 'requestControl').mockResolvedValue({})
    spyOn(teleportApi, 'archiveRemoteSession').mockImplementation(
      () => new Promise<void>((_resolve, reject) => {
        rejectArchive = reject
      }),
    )
    spyOn(console, 'warn').mockImplementation(() => {})

    handleWebSocket.open(first)
    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'task_started',
      task_id: 'agent-task-replacement-client',
      tool_use_id: 'agent-tool-replacement-client',
      description: 'Stop across a renderer reconnect',
      task_type: 'remote_agent',
      remote_session_id: 'remote-session-replacement-client',
    })
    handleWebSocket.message(first, JSON.stringify({ type: 'stop_generation' }))
    await flushMicrotasks()

    handleWebSocket.close(first, 1006, 'renderer restarting during stop')
    handleWebSocket.open(second)
    first.sent.length = 0
    second.sent.length = 0

    rejectArchive?.(new Error('archive confirmation unavailable'))
    await flushMicrotasks()

    expect(first.sent).toHaveLength(0)
    expect(second.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'background_task_stop_failed',
      taskId: 'agent-task-replacement-client',
      message: 'archive confirmation unavailable',
    })
  })

  it('broadcasts a shared Agent stop failure to every requesting renderer', async () => {
    const sessionId = `stop-agent-concurrent-clients-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    const outputCallbacks: Array<(cliMsg: any) => void> = []
    let rejectArchive: ((reason?: unknown) => void) | undefined
    mockTimeout(() => 1)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.push(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    spyOn(conversationService, 'requestControl').mockResolvedValue({})
    spyOn(teleportApi, 'archiveRemoteSession').mockImplementation(
      () => new Promise<void>((_resolve, reject) => {
        rejectArchive = reject
      }),
    )
    spyOn(console, 'warn').mockImplementation(() => {})

    handleWebSocket.open(first)
    handleWebSocket.open(second)
    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'task_started',
      task_id: 'agent-task-concurrent-clients',
      tool_use_id: 'agent-tool-concurrent-clients',
      description: 'Stop from two renderers',
      task_type: 'remote_agent',
      remote_session_id: 'remote-session-concurrent-clients',
    })
    first.sent.length = 0
    second.sent.length = 0

    handleWebSocket.message(first, JSON.stringify({ type: 'stop_generation' }))
    handleWebSocket.message(second, JSON.stringify({ type: 'stop_generation' }))
    rejectArchive?.(new Error('shared archive confirmation failed'))
    await flushMicrotasks()

    const failure = {
      type: 'background_task_stop_failed',
      taskId: 'agent-task-concurrent-clients',
      message: 'shared archive confirmation failed',
    }
    expect(first.sent.map((payload) => JSON.parse(payload))).toContainEqual(failure)
    expect(second.sent.map((payload) => JSON.parse(payload))).toContainEqual(failure)
  })

  it('clears the transcript without waiting for independent strict remote Agent archival', async () => {
    const sessionId = `stop-agent-clear-generation-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    let resolveArchive: (() => void) | undefined
    mockTimeout(() => 1)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue('/tmp/agent-clear-generation')
    spyOn(conversationService, 'getSessionPermissionMode').mockReturnValue('default')
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    spyOn(conversationService, 'clearOutputCallbacks').mockImplementation(() => {})
    const output = mockSessionOutput()
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    const archiveRemoteSession = spyOn(teleportApi, 'archiveRemoteSession').mockImplementation(
      () => new Promise<void>((resolve) => {
        resolveArchive = resolve
      }),
    )
    const append = spyOn(sessionService, 'appendSessionTaskNotification').mockResolvedValue()
    const clearTranscript = spyOn(sessionService, 'clearSessionTranscript').mockResolvedValue()

    handleWebSocket.open(ws)
    output.emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'remote-agent-clear-generation',
      tool_use_id: 'remote-agent-clear-generation-tool',
      description: 'Finalize before replacing the CLI generation',
      task_type: 'remote_agent',
      remote_session_id: 'remote-session-clear-generation',
    })

    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: '/clear' }))
    await flushMicrotasks()
    expect(stopSession).toHaveBeenCalledWith(sessionId)
    expect(clearTranscript).toHaveBeenCalledWith(
      sessionId,
      '/tmp/agent-clear-generation',
      'default',
    )
    expect(archiveRemoteSession).toHaveBeenCalledWith(
      'remote-session-clear-generation',
      { timeoutMs: 1_500 },
    )

    resolveArchive?.()
    await flushMicrotasks()

    expect(append).not.toHaveBeenCalled()
    expect(ws.sent.map((payload) => JSON.parse(payload))).not.toContainEqual(
      expect.objectContaining({
        type: 'system_notification',
        subtype: 'task_notification',
      }),
    )
  })

  it('does not forward an old terminal event after transcript clear commits', async () => {
    const sessionId = `clear-terminal-forward-race-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    let resolveAppend!: () => void
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue('/tmp/clear-terminal-forward-race')
    spyOn(conversationService, 'getSessionPermissionMode').mockReturnValue('default')
    spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    spyOn(conversationService, 'clearOutputCallbacks').mockImplementation(() => {})
    const output = mockSessionOutput()
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    spyOn(sessionService, 'clearSessionTranscript').mockResolvedValue()
    spyOn(sessionService, 'appendSessionTaskNotification').mockImplementation(
      () => new Promise<void>((resolve) => {
        resolveAppend = resolve
      }),
    )

    handleWebSocket.open(ws)
    output.emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'agent-terminal-before-clear',
      tool_use_id: 'agent-terminal-before-clear-tool',
      task_type: 'local_agent',
      description: 'Terminal persistence overlaps clear',
    })
    ws.sent.length = 0
    output.emit({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'agent-terminal-before-clear',
      tool_use_id: 'agent-terminal-before-clear-tool',
      task_type: 'local_agent',
      status: 'completed',
      summary: 'Old generation completed',
    })

    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: '/clear',
    }))
    await flushMicrotasks(30)
    resolveAppend()
    await flushMicrotasks(30)

    const sent = ws.sent.map((payload) => JSON.parse(payload))
    expect(sent).toContainEqual({
      type: 'system_notification',
      subtype: 'session_cleared',
      message: 'Conversation cleared',
    })
    expect(sent).not.toContainEqual(expect.objectContaining({
      type: 'system_notification',
      subtype: 'task_notification',
    }))
  })

  it('retries remote Agent archival independently while clearing the session', async () => {
    const sessionId = `stop-agent-clear-retry-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    mockTimeout((callback) => {
      queueMicrotask(() => callback())
      return 1
    })
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue('/tmp/agent-clear-retry')
    spyOn(conversationService, 'getSessionPermissionMode').mockReturnValue('default')
    spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    spyOn(conversationService, 'clearOutputCallbacks').mockImplementation(() => {})
    const output = mockSessionOutput()
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    const archiveRemoteSession = spyOn(teleportApi, 'archiveRemoteSession')
      .mockRejectedValueOnce(new Error('temporary archive failure'))
      .mockResolvedValue()
    const append = spyOn(sessionService, 'appendSessionTaskNotification').mockResolvedValue()
    const clearTranscript = spyOn(sessionService, 'clearSessionTranscript').mockResolvedValue()

    handleWebSocket.open(ws)
    output.emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'remote-agent-clear-retry',
      tool_use_id: 'remote-agent-clear-retry-tool',
      description: 'Retry archival after clear tears down runtime state',
      task_type: 'remote_agent',
      remote_session_id: 'remote-session-clear-retry',
    })

    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: '/clear' }))
    await flushMicrotasks(30)

    expect(archiveRemoteSession).toHaveBeenCalledTimes(2)
    expect(archiveRemoteSession).toHaveBeenNthCalledWith(
      2,
      'remote-session-clear-retry',
      { timeoutMs: 1_500 },
    )
    expect(clearTranscript).toHaveBeenCalledWith(
      sessionId,
      '/tmp/agent-clear-retry',
      'default',
    )
    expect(append).not.toHaveBeenCalled()
    expect(ws.sent.map((payload) => JSON.parse(payload))).not.toContainEqual(
      expect.objectContaining({ code: 'AGENT_STOP_UNCONFIRMED' }),
    )
  })

  it('reports a late clear archival failure without emitting a turn-terminal error', async () => {
    const sessionId = `stop-agent-clear-warning-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    const archiveRejectors: Array<(reason?: unknown) => void> = []
    mockTimeout((callback) => {
      queueMicrotask(() => callback())
      return 1
    })
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue('/tmp/agent-clear-warning')
    spyOn(conversationService, 'getSessionPermissionMode').mockReturnValue('default')
    spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    spyOn(conversationService, 'clearOutputCallbacks').mockImplementation(() => {})
    const output = mockSessionOutput()
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    spyOn(sessionService, 'clearSessionTranscript').mockResolvedValue()
    const sendMessage = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    spyOn(teleportApi, 'archiveRemoteSession').mockImplementation(
      () => new Promise<void>((_resolve, reject) => {
        archiveRejectors.push(reject)
      }),
    )
    spyOn(console, 'warn').mockImplementation(() => {})

    handleWebSocket.open(first)
    handleWebSocket.open(second)
    output.emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'remote-agent-clear-warning',
      tool_use_id: 'remote-agent-clear-warning-tool',
      task_type: 'remote_agent',
      remote_session_id: 'remote-session-clear-warning',
      description: 'Archive after transcript clear',
    })
    handleWebSocket.message(first, JSON.stringify({
      type: 'user_message',
      content: '/clear',
    }))
    await flushMicrotasks(30)

    handleWebSocket.message(second, JSON.stringify({
      type: 'user_message',
      content: 'New turn after clear',
    }))
    await flushMicrotasks(30)
    expect(sendMessage).toHaveBeenCalledWith(
      sessionId,
      'New turn after clear',
      undefined,
      expect.objectContaining({
        canSend: expect.any(Function),
        messageUuid: expect.any(String),
        onCommitted: expect.any(Function),
      }),
    )

    for (let attempt = 0; attempt < 3; attempt++) {
      await flushMicrotasks(10)
      archiveRejectors[attempt]?.(new Error(`archive failure ${attempt + 1}`))
    }
    await flushMicrotasks(40)

    for (const client of [first, second]) {
      const sent = client.sent.map((payload) => JSON.parse(payload))
      expect(sent).toContainEqual({
        type: 'background_task_stop_failed',
        taskId: 'remote-agent-clear-warning',
        message: 'Conversation cleared, but one or more background Agents could not be fully stopped.',
      })
      expect(sent).not.toContainEqual(expect.objectContaining({
        type: 'error',
        code: 'AGENT_STOP_UNCONFIRMED',
      }))
    }
  })

  it('drains a user admission already waiting on CLI startup before clear commits', async () => {
    const sessionId = `clear-pending-startup-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    let resolveStartup!: () => void
    let runtimeReady = false
    const pendingStartup = new Promise<void>((resolve) => {
      resolveStartup = () => {
        runtimeReady = true
        resolve()
      }
    })
    __registerPendingSessionStartupForTests(sessionId, pendingStartup)
    spyOn(conversationService, 'hasSession').mockImplementation(() => runtimeReady)
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue('/tmp/clear-pending-startup')
    spyOn(conversationService, 'getSessionPermissionMode').mockReturnValue('default')
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    spyOn(conversationService, 'clearOutputCallbacks').mockImplementation(() => {})
    spyOn(conversationService, 'onOutput').mockImplementation(() => {})
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    const clearTranscript = spyOn(sessionService, 'clearSessionTranscript').mockResolvedValue()
    const sendMessage = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)

    handleWebSocket.open(first)
    handleWebSocket.open(second)
    handleWebSocket.message(first, JSON.stringify({
      type: 'user_message',
      content: 'This admission is waiting for startup',
    }))
    await flushMicrotasks(20)

    handleWebSocket.message(second, JSON.stringify({
      type: 'user_message',
      content: '/clear',
    }))
    await flushMicrotasks(20)
    expect(clearTranscript).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()

    resolveStartup()
    await flushMicrotasks(40)

    expect(stopSession).toHaveBeenCalledWith(sessionId)
    expect(clearTranscript).toHaveBeenCalledWith(
      sessionId,
      '/tmp/clear-pending-startup',
      undefined,
    )
    expect(sendMessage).not.toHaveBeenCalled()
    for (const client of [first, second]) {
      expect(client.sent.map((payload) => JSON.parse(payload))).toContainEqual({
        type: 'system_notification',
        subtype: 'session_cleared',
        message: 'Conversation cleared',
      })
    }
  })

  it('does not cancel a new turn that queued behind an already-admitted clear', async () => {
    const sessionId = `clear-queued-replacement-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    let releaseEarlierTransition!: () => void
    const earlierTransition = new Promise<void>((resolve) => {
      releaseEarlierTransition = resolve
    })
    void __enqueueRuntimeTransitionForTests(sessionId, earlierTransition)
    const order: string[] = []
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue('/tmp/clear-queued-replacement')
    spyOn(conversationService, 'getSessionPermissionMode').mockReturnValue('default')
    spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    spyOn(conversationService, 'clearOutputCallbacks').mockImplementation(() => {})
    spyOn(conversationService, 'onOutput').mockImplementation(() => {})
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    spyOn(sessionService, 'clearSessionTranscript').mockImplementation(async () => {
      order.push('clear')
    })
    const sendMessage = spyOn(conversationService, 'sendMessage').mockImplementation(async () => {
      order.push('send')
      return true
    })

    handleWebSocket.open(first)
    handleWebSocket.open(second)
    handleWebSocket.message(first, JSON.stringify({
      type: 'user_message',
      content: '/clear',
    }))
    handleWebSocket.message(second, JSON.stringify({
      type: 'user_message',
      content: 'Run after the queued clear',
    }))
    await flushMicrotasks(20)
    expect(sendMessage).not.toHaveBeenCalled()

    releaseEarlierTransition()
    await flushMicrotasks(60)

    expect(order).toEqual(['clear', 'send'])
    expect(sendMessage).toHaveBeenCalledWith(
      sessionId,
      'Run after the queued clear',
      undefined,
      expect.objectContaining({
        canSend: expect.any(Function),
        messageUuid: expect.any(String),
        onCommitted: expect.any(Function),
      }),
    )
  })

  it('serializes a new turn behind transcript clear without waiting for remote archival', async () => {
    const sessionId = `stop-agent-clear-barrier-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    let resolveClear!: () => void
    let resolveArchive!: () => void
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue('/tmp/agent-clear-barrier')
    spyOn(conversationService, 'getSessionPermissionMode').mockReturnValue('default')
    spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    spyOn(conversationService, 'clearOutputCallbacks').mockImplementation(() => {})
    const output = mockSessionOutput()
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    const getCustomTitle = spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    const sendMessage = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    spyOn(sessionService, 'clearSessionTranscript').mockImplementation(
      () => new Promise<void>((resolve) => {
        resolveClear = resolve
      }),
    )
    spyOn(teleportApi, 'archiveRemoteSession').mockImplementation(
      () => new Promise<void>((resolve) => {
        resolveArchive = resolve
      }),
    )

    handleWebSocket.open(first)
    handleWebSocket.open(second)
    await flushMicrotasks()
    getCustomTitle.mockClear()
    output.emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'remote-agent-clear-barrier',
      tool_use_id: 'remote-agent-clear-barrier-tool',
      task_type: 'remote_agent',
      remote_session_id: 'remote-session-clear-barrier',
      description: 'Archive independently of the clear barrier',
    })
    handleWebSocket.message(first, JSON.stringify({ type: 'user_message', content: '/clear' }))
    await flushMicrotasks()

    handleWebSocket.message(second, JSON.stringify({
      type: 'user_message',
      content: 'Start only after clear commits',
    }))
    await flushMicrotasks()
    expect(getCustomTitle).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()

    resolveClear()
    await flushMicrotasks(30)

    for (const client of [first, second]) {
      expect(client.sent.map((payload) => JSON.parse(payload))).toContainEqual({
        type: 'system_notification',
        subtype: 'session_cleared',
        message: 'Conversation cleared',
      })
    }
    expect(getCustomTitle).toHaveBeenCalledWith(sessionId)
    expect(sendMessage).toHaveBeenCalledWith(
      sessionId,
      'Start only after clear commits',
      undefined,
      expect.objectContaining({
        canSend: expect.any(Function),
        messageUuid: expect.any(String),
        onCommitted: expect.any(Function),
      }),
    )
    resolveArchive()
    await flushMicrotasks()
  })

  it.each(['success', 'write failure', 'disconnected', 'post-write notification failure'])(
    'correlates /clear only on its original socket after %s', async outcome => {
      const sessionId = crypto.randomUUID()
      const origin = makeClientSocket(sessionId)
      const peer = makeClientSocket(sessionId)
      const frames = (client: typeof origin) => client.sent.map(raw => JSON.parse(raw))
      const write = Promise.withResolvers<void>()
      const started = Promise.withResolvers<void>()
      spyOn(conversationService, 'hasSession').mockReturnValue(true)
      spyOn(conversationService, 'getSessionWorkDir').mockReturnValue('/tmp/fixture')
      spyOn(conversationService, 'stopSession').mockImplementation(() => {})
      spyOn(conversationService, 'clearOutputCallbacks').mockImplementation(() => {})
      const clear = spyOn(sessionService, 'clearSessionTranscript').mockImplementation(() => {
        started.resolve()
        return write.promise
      })
      handleWebSocket.open(origin)
      handleWebSocket.open(peer)
      const clearRequestId = crypto.randomUUID()
      handleWebSocket.message(origin, JSON.stringify({ type: 'user_message', content: '/clear', clearRequestId, replyAnchor: 'private' }))
      await started.promise
      if (outcome === 'post-write notification failure') {
        Object.assign(origin.data, {
          browserSessions: { forget() { throw new Error('fixture notification failed') } },
        })
      }
      const replacement = makeClientSocket(sessionId)
      try {
        expect(frames(origin).some(row => row.clearRequestId || row.subtype === 'session_cleared')).toBe(false)
        if (outcome === 'disconnected') {
          handleWebSocket.close(origin, 1000, 'fixture')
          handleWebSocket.open(replacement)
        }
      } finally {
        if (outcome === 'write failure') write.reject(new Error('fixture disk full'))
        else write.resolve()
        await flushMicrotasks(40)
      }
      const result = outcome === 'write failure'
        ? { type: 'error', code: 'SESSION_CLEAR_FAILED', message: 'fixture disk full' }
        : { type: 'system_notification', subtype: 'session_cleared', message: 'Conversation cleared' }
      expect(clear).toHaveBeenCalledTimes(1)
      expect(frames(peer)).toContainEqual(result)
      const broadcast = frames(peer)
      const index = broadcast.findIndex(frame => frame.code === 'SESSION_CLEAR_FAILED' || frame.subtype === 'session_cleared')
      expect(broadcast[index + 1]).toEqual(outcome === 'write failure'
        ? { type: 'status', state: 'idle' }
        : { type: 'message_complete', usage: { input_tokens: 0, output_tokens: 0 } })
      expect(frames(peer).some(row => row.clearRequestId || row.replyAnchor)).toBe(false)
      if (outcome === 'disconnected') {
        expect(frames(replacement)).toContainEqual(result)
        expect(frames(replacement).some(row => row.clearRequestId)).toBe(false)
        expect(frames(origin).some(row => row.clearRequestId)).toBe(false)
      } else {
        expect(frames(origin).filter(row => row.clearRequestId)).toEqual([{
          ...result, clearRequestId, ...(outcome === 'write failure' && { replyAnchor: 'private' }),
        }])
      }
      expect(frames(origin)[0]).toMatchObject({ type: 'connected', clearReceipts: true })
    },
  )

  it('reports simultaneous /clear attempts with identical IDs to the right connections', async () => {
    const sessionId = crypto.randomUUID()
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    spyOn(conversationService, 'clearOutputCallbacks').mockImplementation(() => {})
    const write = spyOn(sessionService, 'clearSessionTranscript')
      .mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('second write failed'))
    const request = JSON.stringify({ type: 'user_message', content: '/clear', clearRequestId: 'same' })
    handleWebSocket.open(first)
    handleWebSocket.open(second)
    handleWebSocket.message(first, request)
    handleWebSocket.message(second, request)
    await migrationMaintenance.drain()
    expect(write).toHaveBeenCalledTimes(2)
    const receipts = (client: typeof first) => client.sent.map(raw => JSON.parse(raw)).filter(frame => frame.clearRequestId)
    expect(receipts(first)).toEqual([expect.objectContaining({ subtype: 'session_cleared', clearRequestId: 'same' })])
    expect(receipts(second)).toEqual([expect.objectContaining({ code: 'SESSION_CLEAR_FAILED', clearRequestId: 'same' })])
  })

  it('correlates a rejected /clear without reflecting malformed or unrelated IDs', () => {
    const ws = makeClientSocket(crypto.randomUUID())
    migrationMaintenance.begin()
    const send = (content: string, clearRequestId: unknown) =>
      handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content, clearRequestId }))
    send('/clear', 'valid-id')
    send('/clear', ['bad'])
    send('/clear', 'a'.repeat(129))
    send('hello', 'unrelated')
    const errors = ws.sent.map(raw => JSON.parse(raw))
    expect(errors.map(row => row.code)).toEqual(Array(4).fill('MIGRATION_IN_PROGRESS'))
    expect(errors.map(row => row.clearRequestId)).toEqual(['valid-id', undefined, undefined, undefined])
  })

  it('persists stopped Agent bookends when transcript clear fails', async () => {
    const sessionId = `stop-agent-clear-failed-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue('/tmp/agent-clear-failed')
    spyOn(conversationService, 'getSessionPermissionMode').mockReturnValue('default')
    spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    spyOn(conversationService, 'clearOutputCallbacks').mockImplementation(() => {})
    const output = mockSessionOutput()
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    spyOn(sessionService, 'clearSessionTranscript').mockRejectedValue(
      new Error('transcript replacement failed'),
    )
    const append = spyOn(sessionService, 'appendSessionTaskNotification').mockResolvedValue()

    handleWebSocket.open(first)
    handleWebSocket.open(second)
    output.emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'local-agent-clear-failed',
      tool_use_id: 'local-agent-clear-failed-tool',
      task_type: 'local_agent',
      description: 'Retain a terminal state after clear fails',
    })
    output.emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'bash-clear-failed',
      tool_use_id: 'bash-clear-failed-tool',
      task_type: 'local_bash',
      description: 'Shell work in the runtime whose clear fails',
    })
    handleWebSocket.message(first, JSON.stringify({ type: 'user_message', content: '/clear', replyAnchor: 'private-thread' }))
    await flushMicrotasks(30)

    for (const client of [first, second]) {
      const clearErrors = client.sent.map(payload => JSON.parse(payload)).filter(msg => msg.code === 'SESSION_CLEAR_FAILED')
      expect(clearErrors).toEqual([{
        type: 'error',
        message: 'transcript replacement failed',
        code: 'SESSION_CLEAR_FAILED',
        ...(client === first ? { replyAnchor: 'private-thread' } : {}),
      }])
      expect(client.sent.map((payload) => JSON.parse(payload))).toContainEqual({
        type: 'status',
        state: 'idle',
      })
    }
    expect(append).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      taskId: 'local-agent-clear-failed',
      status: 'stopped',
    }))
    expect(first.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'system_notification',
      subtype: 'task_notification',
      data: expect.objectContaining({
        task_id: 'local-agent-clear-failed',
        status: 'stopped',
      }),
    })
    expect(append).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      taskId: 'bash-clear-failed',
      toolUseId: 'bash-clear-failed-tool',
      status: 'failed',
    }))
    expect(first.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'system_notification',
      subtype: 'task_notification',
      data: expect.objectContaining({
        task_id: 'bash-clear-failed',
        status: 'failed',
      }),
    })
  })

  it('keeps an archived remote Agent stopped when its local control response is lost', async () => {
    const sessionId = `stop-agent-archive-control-race-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    const outputCallbacks: Array<(cliMsg: any) => void> = []
    let rejectControl: ((reason?: unknown) => void) | undefined
    mockTimeout(() => 1)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.push(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    const requestControl = spyOn(conversationService, 'requestControl').mockImplementation(
      () => new Promise<Record<string, unknown>>((_resolve, reject) => {
        rejectControl = reject
      }),
    )
    const archiveRemoteSession = spyOn(teleportApi, 'archiveRemoteSession').mockResolvedValue()
    const append = spyOn(sessionService, 'appendSessionTaskNotification').mockResolvedValue()

    handleWebSocket.open(first)
    handleWebSocket.open(second)
    const taskStarted = {
      type: 'system',
      subtype: 'task_started',
      task_id: 'remote-agent-control-race',
      tool_use_id: 'remote-agent-control-race-tool',
      description: 'Remote review with a lost control response',
      task_type: 'remote_agent',
      remote_session_id: 'remote-session-control-race',
    }
    for (const callback of outputCallbacks) callback(taskStarted)
    first.sent.length = 0
    second.sent.length = 0

    handleWebSocket.message(second, JSON.stringify({ type: 'stop_generation' }))
    await flushMicrotasks()

    const cliCompletedAfterArchive = {
      type: 'system',
      subtype: 'task_notification',
      task_id: 'remote-agent-control-race',
      tool_use_id: 'remote-agent-control-race-tool',
      task_type: 'remote_agent',
      status: 'completed',
      summary: 'Remote task completed successfully',
    }
    for (const callback of outputCallbacks) callback(cliCompletedAfterArchive)
    await flushMicrotasks()
    rejectControl?.(new Error('Control response was lost'))
    await flushMicrotasks()

    // Every callback observes the same late CLI event. Repeat it after the
    // synthetic bookend to prove the session tombstone suppresses all observers.
    for (const callback of outputCallbacks) callback(cliCompletedAfterArchive)
    const lateProgressAfterStop = {
      type: 'system',
      subtype: 'task_progress',
      task_id: 'remote-agent-control-race',
      tool_use_id: 'remote-agent-control-race-tool',
      task_type: 'remote_agent',
      description: 'Remote review with a lost control response',
      summary: 'A stale poll still reported progress',
    }
    for (const callback of outputCallbacks) callback(lateProgressAfterStop)
    await flushMicrotasks()

    expect(requestControl.mock.calls).toEqual([
      [sessionId, { subtype: 'stop_task', task_id: 'remote-agent-control-race' }, 3_000],
    ])
    expect(archiveRemoteSession).toHaveBeenCalledTimes(1)
    expect(append).toHaveBeenCalledTimes(1)
    expect(append).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      taskId: 'remote-agent-control-race',
      status: 'stopped',
    }))
    for (const ws of [first, second]) {
      const terminalStatuses = ws.sent
        .map((payload) => JSON.parse(payload))
        .filter((payload) =>
          payload.type === 'system_notification' &&
          payload.subtype === 'task_notification' &&
          payload.data?.task_id === 'remote-agent-control-race',
        )
        .map((payload) => payload.data.status)
      expect(terminalStatuses).toEqual(['stopped'])
      expect(ws.sent.map((payload) => JSON.parse(payload))).not.toContainEqual({
        type: 'system_notification',
        subtype: 'task_progress',
        data: expect.objectContaining({ task_id: 'remote-agent-control-race' }),
      })
    }
  })

  it('stops a late Agent exactly once after the interrupted result closes the foreground turn', async () => {
    const sessionId = `stop-agent-late-start-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    const outputCallbacks: Array<(cliMsg: any) => void> = []
    let cliRunning = true
    spyOn(conversationService, 'hasSession').mockImplementation(() => cliRunning)
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.push(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    const requestControl = spyOn(conversationService, 'requestControl').mockImplementation(
      async () => {
        cliRunning = false
        throw new Error('CLI session is not running')
      },
    )
    spyOn(sessionService, 'appendSessionTaskNotification').mockResolvedValue()
    const archiveRemoteSession = spyOn(teleportApi, 'archiveRemoteSession').mockResolvedValue()

    handleWebSocket.open(first)
    handleWebSocket.open(second)
    handleWebSocket.message(first, JSON.stringify({ type: 'stop_generation' }))
    for (const callback of outputCallbacks) {
      callback({
        type: 'result',
        subtype: 'error',
        is_error: true,
        result: 'Interrupted',
        usage: { input_tokens: 0, output_tokens: 0 },
      })
    }
    first.sent.length = 0
    second.sent.length = 0

    const lateAgent = {
      type: 'system',
      subtype: 'task_started',
      task_id: 'late-agent-task',
      tool_use_id: 'late-agent-tool',
      description: 'Late detached review',
      task_type: 'remote_agent',
      remote_session_id: 'remote-session-late-agent',
    }
    for (const callback of outputCallbacks) callback(lateAgent)
    await flushMicrotasks()

    expect(requestControl.mock.calls).toEqual([
      [sessionId, { subtype: 'stop_task', task_id: 'late-agent-task' }, 3_000],
    ])
    expect(archiveRemoteSession).toHaveBeenCalledWith(
      'remote-session-late-agent',
      { timeoutMs: 1_500 },
    )
    for (const ws of [first, second]) {
      const sent = ws.sent.map((payload) => JSON.parse(payload))
      expect(sent).not.toContainEqual({
        type: 'status',
        state: 'tool_executing',
        verb: 'Late detached review',
      })
      expect(sent).toContainEqual({
        type: 'system_notification',
        subtype: 'task_notification',
        data: expect.objectContaining({
          task_id: 'late-agent-task',
          tool_use_id: 'late-agent-tool',
          status: 'stopped',
        }),
      })
      expect(sent).not.toContainEqual(
        expect.objectContaining({ type: 'background_task_stop_failed' }),
      )
    }

    const lateBash = {
      type: 'system',
      subtype: 'task_started',
      task_id: 'late-bash-task',
      tool_use_id: 'late-bash-tool',
      description: 'Late shell task',
      task_type: 'local_bash',
    }
    for (const callback of outputCallbacks) callback(lateBash)
    await Promise.resolve()

    expect(requestControl).toHaveBeenCalledTimes(1)
  })

  it('force-stops and closes a late Agent when task-scoped control fails', async () => {
    const sessionId = `stop-agent-late-failure-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    const outputCallbacks: Array<(cliMsg: any) => void> = []
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.push(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    const requestControl = spyOn(conversationService, 'requestControl').mockRejectedValue(
      new Error('Late Agent stop failed'),
    )
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    spyOn(sessionService, 'appendSessionTaskNotification').mockResolvedValue()

    handleWebSocket.open(first)
    handleWebSocket.open(second)
    handleWebSocket.message(second, JSON.stringify({ type: 'stop_generation' }))
    first.sent.length = 0
    second.sent.length = 0

    const lateAgent = {
      type: 'system',
      subtype: 'task_started',
      task_id: 'late-agent-failure-task',
      tool_use_id: 'late-agent-failure-tool',
      description: 'Late detached review',
      task_type: 'local_agent',
    }
    for (const callback of outputCallbacks) callback(lateAgent)
    await flushMicrotasks()

    expect(requestControl.mock.calls).toEqual([
      [sessionId, { subtype: 'stop_task', task_id: 'late-agent-failure-task' }, 3_000],
    ])
    expect(stopSession).toHaveBeenCalledWith(sessionId)
    for (const ws of [first, second]) {
      expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
        type: 'system_notification',
        subtype: 'task_notification',
        data: expect.objectContaining({
          task_id: 'late-agent-failure-task',
          status: 'stopped',
        }),
      })
    }
  })

  it('keeps the Agent stop latch when a replacement user message is rejected', async () => {
    const sessionId = `stop-agent-invalid-message-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    const output = mockSessionOutput()
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    const requestControl = spyOn(conversationService, 'requestControl').mockResolvedValue({})

    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: '/clear unexpected',
    }))
    await Promise.resolve()

    output.emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'late-agent-after-invalid-message',
      tool_use_id: 'late-agent-after-invalid-message-tool',
      description: 'Late Agent after rejected message',
      task_type: 'local_agent',
    })
    await Promise.resolve()

    expect(requestControl).toHaveBeenCalledWith(sessionId, {
      subtype: 'stop_task',
      task_id: 'late-agent-after-invalid-message',
    }, 3_000)
  })

  it('keeps the Agent stop latch while a replacement send is pending or fails', async () => {
    const sessionId = `stop-agent-pending-message-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const outputCallbacks = new Set<(cliMsg: any) => void>()
    let resolveSend!: (sent: boolean) => void
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.add(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_sid, callback) => {
      outputCallbacks.delete(callback)
    })
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    spyOn(conversationService, 'sendMessage').mockImplementation(
      () => new Promise<boolean>((resolve) => {
        resolveSend = resolve
      }),
    )
    const requestControl = spyOn(conversationService, 'requestControl').mockResolvedValue({})

    const emitAgentStart = (taskId: string) => {
      const event = {
        type: 'system',
        subtype: 'task_started',
        task_id: taskId,
        tool_use_id: `${taskId}-tool`,
        description: taskId,
        task_type: 'local_agent',
      }
      for (const callback of [...outputCallbacks]) callback(event)
    }

    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: '',
    }))
    await flushMicrotasks()

    emitAgentStart('agent-while-send-pending')
    await flushMicrotasks()
    expect(requestControl).toHaveBeenCalledWith(sessionId, {
      subtype: 'stop_task',
      task_id: 'agent-while-send-pending',
    }, 3_000)

    resolveSend(false)
    await flushMicrotasks()
    emitAgentStart('agent-after-send-failed')
    await flushMicrotasks()
    expect(requestControl).toHaveBeenCalledWith(sessionId, {
      subtype: 'stop_task',
      task_id: 'agent-after-send-failed',
    }, 3_000)
  })

  it.each(['thread-a', null])('returns the committed SDK UUID and startup rejection to the originating reply anchor (%s)', async replyAnchor => {
    const sessionId = crypto.randomUUID()
    const ws = makeClientSocket(sessionId)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation(() => {})
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Fixture')
    const send = spyOn(conversationService, 'sendMessage').mockImplementation(async (_sid, _text, _files, options) => {
      options?.onCommitted?.()
      return true
    })
    const other = makeClientSocket(sessionId)
    handleWebSocket.open(ws)
    handleWebSocket.open(other)
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'same', replyAnchor: 'superseded' }))
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'same', replyAnchor }))
    await flushMicrotasks(60)
    expect(send).toHaveBeenCalledTimes(1)
    expect(ws.sent.map(raw => JSON.parse(raw)).filter(msg => msg.type === 'input_committed')).toEqual([
      { type: 'input_committed', messageUuid: send.mock.calls[0]?.[3]?.messageUuid, replyAnchor },
    ])
    expect(other.sent.map(raw => JSON.parse(raw)).some(msg => msg.type === 'input_committed')).toBe(false)
    send.mockResolvedValue(false)
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'B', replyAnchor: 'thread-b' }))
    await flushMicrotasks(60)
    expect(ws.sent.map(raw => JSON.parse(raw))).toContainEqual(expect.objectContaining({ type: 'error', code: 'CLI_NOT_RUNNING', replyAnchor: 'thread-b' }))
  })

  it.each(['before commit', 'while queued', 'while running'])('restores a lost IM receipt only to its authenticated owner reconnecting %s', async reconnectAt => {
    const sessionId = crypto.randomUUID()
    const owner = crypto.randomUUID()
    const makeOwnerSocket = (replyOwner: string, powerActivityLeaseAuthorized = true) => {
      const socket = makeClientSocket(sessionId)
      Object.assign(socket.data, { replyOwner, powerActivityLeaseAuthorized })
      return socket
    }
    const submitting = makeOwnerSocket(owner)
    const reconnect = makeOwnerSocket(owner)
    const unrelated = makeOwnerSocket(crypto.randomUUID())
    const unauthorized = makeOwnerSocket(owner, false)
    const callbacks = new Set<(frame: any) => void>()
    const emit = (frame: any) => { for (const callback of [...callbacks]) callback(frame) }
    const emitStart = () => emit({ type: 'system', subtype: 'input_turn_start', message_uuids: [sdkUuid] })
    let sdkUuid: string | undefined
    let commit!: () => void
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => { callbacks.add(callback) })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_sid, callback) => { callbacks.delete(callback) })
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Fixture')
    const send = spyOn(conversationService, 'sendMessage').mockImplementation(async (_sid, _text, _files, options) => {
      sdkUuid = options?.messageUuid
      await new Promise<void>(resolve => { commit = () => { options?.onCommitted?.(); resolve() } })
      return true
    })

    handleWebSocket.open(submitting)
    handleWebSocket.message(submitting, JSON.stringify({ type: 'user_message', content: 'same prompt', replyAnchor: 'platform-secret' }))
    await flushMicrotasks(30)
    expect(send).toHaveBeenCalledTimes(1)
    handleWebSocket.close(submitting, 1006, 'submitting client disconnected')
    if (reconnectAt !== 'before commit') commit()
    if (reconnectAt === 'while running') emitStart()
    handleWebSocket.open(reconnect)
    handleWebSocket.open(unrelated)
    handleWebSocket.open(unauthorized)
    if (reconnectAt === 'before commit') commit()
    if (reconnectAt !== 'while running') emitStart()

    const frames = reconnect.sent.map(raw => JSON.parse(raw))
    const receipt = frames.findIndex(frame => frame.type === 'input_committed')
    const boundary = frames.findIndex(frame => ['input_turn_snapshot', 'input_turn_start'].includes(frame.type) && frame.messageUuids.includes(sdkUuid))
    expect(frames[receipt]).toEqual({ type: 'input_committed', messageUuid: sdkUuid, replyAnchor: 'platform-secret' })
    expect(boundary).toBeGreaterThan(receipt)
    for (const other of [unrelated, unauthorized]) {
      expect(other.sent.join('')).not.toContain('platform-secret')
      expect(other.sent.join('')).not.toContain(owner)
    }
    expect(send).toHaveBeenCalledTimes(1)

    emit({ type: 'result', subtype: 'success', is_error: false })
    reconnect.sent.length = 0
    handleWebSocket.message(reconnect, JSON.stringify({ type: 'sync_state' }))
    expect(reconnect.sent.join('')).not.toContain('platform-secret')
  })

  it('cancels the same pending user admission when Stop arrives before CLI startup', async () => {
    const sessionId = `stop-pending-admission-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    let resolveTitle!: (title: string | null) => void
    spyOn(conversationService, 'hasSession').mockReturnValue(false)
    const startSession = spyOn(conversationService, 'startSession').mockResolvedValue()
    const sendMessage = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    spyOn(sessionService, 'getCustomTitle').mockImplementation(
      () => new Promise((resolve) => {
        resolveTitle = resolve
      }),
    )

    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: 'Do not start this turn after Stop',
    }))
    await flushMicrotasks()

    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    resolveTitle(null)
    await flushMicrotasks(30)

    expect(startSession).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('broadcasts foreground Stop and its force-kill fallback to every renderer', () => {
    const sessionId = `stop-multi-renderer-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    let forceKill!: () => void
    mockTimeout((callback, delay) => {
      if (delay === 3_000) forceKill = callback
      return 1
    })
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {})

    handleWebSocket.open(first)
    handleWebSocket.open(second)
    __markActiveTurnForTests(sessionId)
    first.sent.length = 0
    second.sent.length = 0

    handleWebSocket.message(first, JSON.stringify({ type: 'stop_generation' }))

    for (const client of [first, second]) {
      expect(client.sent.map((payload) => JSON.parse(payload))).toContainEqual({
        type: 'status',
        state: 'idle',
      })
    }
    forceKill()
    expect(stopSession).toHaveBeenCalledWith(sessionId)
  })

  it('reaps a send that was still awaiting acknowledgement when Stop arrived', async () => {
    const sessionId = `stop-inflight-send-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    let resolveSend!: (sent: boolean) => void
    const timerCallbacks: Array<() => void> = []
    mockTimeout((callback) => {
      timerCallbacks.push(callback)
      return 1
    })
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation(() => {})
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    spyOn(conversationService, 'sendMessage').mockImplementation(
      () => new Promise<boolean>((resolve) => {
        resolveSend = resolve
      }),
    )
    const sendInterrupt = spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {})

    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: 'This send has already entered the runtime',
    }))
    await flushMicrotasks(30)

    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    expect(sendInterrupt).toHaveBeenCalledWith(sessionId)

    resolveSend(true)
    await flushMicrotasks(30)
    expect(stopSession).toHaveBeenCalledWith(sessionId)

    for (const callback of timerCallbacks) callback()
    expect(stopSession).toHaveBeenCalledWith(sessionId)
  })

  it('keeps the committed turn boundary callback when Stop wins the await continuation', async () => {
    const sessionId = `stop-committed-send-continuation-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const outputCallbacks = new Set<(cliMsg: any) => void>()
    let releaseSend!: () => void
    const sendContinuation = new Promise<void>((resolve) => {
      releaseSend = resolve
    })
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.add(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_sid, callback) => {
      outputCallbacks.delete(callback)
    })
    spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    spyOn(conversationService, 'sendMessage').mockImplementation(
      async (_sid, _content, _attachments, options) => {
        options?.onCommitted?.()
        await sendContinuation
        return true
      },
    )

    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: 'Committed before the handler resumed',
    }))
    await flushMicrotasks(30)
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    releaseSend()
    await flushMicrotasks(30)

    const interruptedResult = {
      type: 'result',
      subtype: 'error',
      is_error: true,
      result: 'Interrupted',
      usage: { input_tokens: 0, output_tokens: 0 },
    }
    for (const callback of [...outputCallbacks]) callback(interruptedResult)
    await flushMicrotasks()
    ws.sent.length = 0
    handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))

    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'session_state',
      turnState: 'idle',
      activeBackgroundTaskIds: [],
    })
  })

  it('does not let an old pending-send fallback kill a replacement admission', async () => {
    const sessionId = `stop-pending-send-replacement-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    let resolveFirstSend!: (sent: boolean) => void
    let resolveSecondSend!: (sent: boolean) => void
    let sendCount = 0
    let forceKill!: () => void
    mockTimeout((callback, delay) => {
      if (delay === 3_000) forceKill = callback
      return 1
    })
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation(() => {})
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    spyOn(conversationService, 'sendMessage').mockImplementation(() => {
      sendCount++
      return new Promise<boolean>((resolve) => {
        if (sendCount === 1) resolveFirstSend = resolve
        else resolveSecondSend = resolve
      })
    })
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {})

    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: 'Old turn with pending send acknowledgement',
    }))
    await flushMicrotasks(30)
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: 'Replacement turn owns the runtime now',
    }))
    await flushMicrotasks(30)

    forceKill()
    expect(stopSession).not.toHaveBeenCalled()

    resolveFirstSend(true)
    await flushMicrotasks(20)
    expect(stopSession).not.toHaveBeenCalled()

    resolveSecondSend(true)
    await flushMicrotasks(20)
    expect(stopSession).not.toHaveBeenCalled()
  })

  it('releases the Agent stop latch only after the replacement replay is attributed', async () => {
    const sessionId = `stop-agent-successful-message-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const outputCallbacks = new Set<(cliMsg: any) => void>()
    let resolveSend!: (sent: boolean) => void
    let commitSend!: () => void
    let replacementUuid = ''
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.add(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_sid, callback) => {
      outputCallbacks.delete(callback)
    })
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    spyOn(conversationService, 'sendMessage').mockImplementation(
      (_sid, _content, _attachments, options) => new Promise<boolean>((resolve) => {
        replacementUuid = options?.messageUuid ?? ''
        commitSend = options?.onCommitted ?? (() => {})
        resolveSend = resolve
      }),
    )
    const requestControl = spyOn(conversationService, 'requestControl').mockResolvedValue({})

    const emitAgentStart = (taskId: string) => {
      const event = {
        type: 'system',
        subtype: 'task_started',
        task_id: taskId,
        tool_use_id: `${taskId}-tool`,
        description: taskId,
        task_type: 'local_agent',
      }
      for (const callback of [...outputCallbacks]) callback(event)
    }
    const emitReplay = (content: string, uuid: string) => {
      const event = {
        type: 'user',
        isReplay: true,
        uuid,
        message: { role: 'user', content },
      }
      for (const callback of [...outputCallbacks]) callback(event)
    }

    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: 'Replacement turn owns this boundary',
    }))
    await flushMicrotasks()

    emitAgentStart('agent-before-send-succeeds')
    await flushMicrotasks()
    expect(requestControl).toHaveBeenCalledTimes(1)

    commitSend()
    resolveSend(true)
    await flushMicrotasks()
    emitAgentStart('agent-after-send-ack')
    await flushMicrotasks()
    expect(requestControl).toHaveBeenCalledTimes(2)

    emitReplay('Replacement turn owns this boundary', crypto.randomUUID())
    emitAgentStart('agent-after-wrong-replay')
    await flushMicrotasks()
    expect(requestControl).toHaveBeenCalledTimes(3)

    emitReplay('Replacement turn owns this boundary', replacementUuid)
    emitAgentStart('agent-after-matching-replay')
    await flushMicrotasks()
    expect(requestControl).toHaveBeenCalledTimes(3)
  })

  it('does not attribute an interrupted result or stale replay to a replacement turn', async () => {
    const sessionId = `stop-replacement-boundary-${crypto.randomUUID()}`
    let finishReplacementSend!: (sent: boolean) => void
    const ws = makeClientSocket(sessionId)
    const outputCallbacks = new Set<(cliMsg: any) => void>()
    const sentUuids: string[] = []
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.add(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_sid, callback) => {
      outputCallbacks.delete(callback)
    })
    spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    spyOn(conversationService, 'sendMessage').mockImplementation(
      async (_sid, _content, _attachments, options) => {
        sentUuids.push(options?.messageUuid ?? '')
        options?.onCommitted?.()
        if (sentUuids.length === 2) return new Promise<boolean>(resolve => { finishReplacementSend = resolve })
        return true
      },
    )
    const requestControl = spyOn(conversationService, 'requestControl').mockResolvedValue({})
    spyOn(sessionService, 'appendSessionTaskNotification').mockResolvedValue()

    const emit = (event: any) => {
      for (const callback of [...outputCallbacks]) callback(event)
    }
    const emitAgentStart = (taskId: string) => emit({
      type: 'system',
      subtype: 'task_started',
      task_id: taskId,
      tool_use_id: `${taskId}-tool`,
      description: taskId,
      task_type: 'local_agent',
    })

    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: 'Repeat this exact prompt',
    }))
    await flushMicrotasks(30)
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: 'Repeat this exact prompt',
    }))
    await flushMicrotasks(30)
    ws.sent.length = 0

    emit({
      type: 'result',
      subtype: 'error',
      is_error: true,
      result: 'Interrupted',
      usage: { input_tokens: 0, output_tokens: 0 },
    })
    emit({
      type: 'user',
      isReplay: true,
      uuid: sentUuids[0],
      message: { role: 'user', content: 'Repeat this exact prompt' },
    })
    emitAgentStart('agent-before-replacement-replay')
    await flushMicrotasks()

    const beforeReplacementReplay = ws.sent.map((payload) => JSON.parse(payload))
    expect(beforeReplacementReplay).not.toContainEqual(expect.objectContaining({ type: 'error' }))
    expect(beforeReplacementReplay).not.toContainEqual({
      type: 'message_complete',
      usage: { input_tokens: 0, output_tokens: 0 },
    })
    expect(requestControl).toHaveBeenCalledWith(sessionId, {
      subtype: 'stop_task',
      task_id: 'agent-before-replacement-replay',
    }, 3_000)

    emit({ type: 'system', subtype: 'input_turn_start', message_uuids: [sentUuids[0]] })
    emit({ type: 'system', subtype: 'input_turn_start', message_uuids: ['batched', sentUuids[1]] })
    emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'replacement output' }] } })
    expect(ws.sent.map(raw => JSON.parse(raw)).filter(msg => ['input_turn_start', 'content_delta'].includes(msg.type))).toEqual([
      { type: 'input_turn_start', messageUuids: ['batched', sentUuids[1]] },
      { type: 'content_delta', text: 'replacement output' },
    ])
    finishReplacementSend(true)
    const reconnect = makeClientSocket(sessionId)
    handleWebSocket.open(reconnect)
    for (const client of [reconnect, ws]) {
      if (client === ws) handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
      expect(client.sent.map(raw => JSON.parse(raw))).toContainEqual({ type: 'input_turn_snapshot', messageUuids: ['batched', sentUuids[1]] })
    }
    emit({
      type: 'user',
      isReplay: true,
      uuid: sentUuids[1],
      message: { role: 'user', content: 'Repeat this exact prompt' },
    })
    emitAgentStart('agent-owned-by-replacement')
    emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      usage: { input_tokens: 1, output_tokens: 2 },
    })
    await flushMicrotasks()

    expect(requestControl).not.toHaveBeenCalledWith(sessionId, {
      subtype: 'stop_task',
      task_id: 'agent-owned-by-replacement',
    }, 3_000)
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'message_complete',
      usage: {
        input_tokens: 1,
        output_tokens: 2,
      },
    })
  })

  it('delivers a late memory save after result while the next input is still being prepared', async () => {
    const sessionId = crypto.randomUUID()
    const ws = makeClientSocket(sessionId)
    const sdk = makeSdkSocket(sessionId, 'fixture')
    const emit = (frame: object) => handleWebSocket.message(sdk, JSON.stringify({ session_id: sessionId, ...frame }))
    const preparing = deferred<boolean>()
    const send = spyOn(conversationService, 'sendMessage').mockReturnValue(preparing.promise).mockResolvedValueOnce(true)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Fixture')
    const sessions = (conversationService as unknown as { sessions: Map<string, object> }).sessions
    sessions.set(sessionId, {
      sdkToken: 'fixture', pendingOutbound: [], sdkMessages: [], outputCallbacks: [],
      pendingPermissionRequests: new Map(), cliRuntime: { cliRuntimeId: 'bundled' },
    })
    try {
      handleWebSocket.open(sdk)
      handleWebSocket.open(ws)
      handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'first' }))
      await flushMicrotasks(30)
      const firstUuid = send.mock.calls[0]?.[3]?.messageUuid
      expect(firstUuid).toBeString()
      emit({ type: 'system', subtype: 'input_turn_start', message_uuids: [firstUuid] })
      emit({ type: 'result', subtype: 'success', is_error: false })
      expect(getSessionTurnState(sessionId)).toBe('idle')

      handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'second' }))
      await flushMicrotasks(30)
      expect(send).toHaveBeenCalledTimes(2)
      ws.sent.length = 0
      const receipt = {
        type: 'system', subtype: 'memory_saved', uuid: crypto.randomUUID(), writtenPaths: ['/fixture/memory/topic.md'],
      }
      emit({ type: 'system', subtype: 'status', status: 'compacting' })
      emit({ ...receipt, uuid: crypto.randomUUID(), session_id: crypto.randomUUID() })
      emit(receipt)
      expect(ws.sent.map(raw => JSON.parse(raw))).toEqual([{
        type: 'system_notification', subtype: 'memory_saved',
        data: { uuid: receipt.uuid, writtenPaths: receipt.writtenPaths },
      }])
    } finally {
      preparing.resolve(true)
      await flushMicrotasks()
      sessions.delete(sessionId)
    }
  })

  it('restores the executing batch and a later tool-time replay across disconnects', async () => {
    const sessionId = crypto.randomUUID()
    const ws = makeClientSocket(sessionId)
    const callbacks = new Set<(frame: any) => void>()
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => { callbacks.add(callback) })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_sid, callback) => { callbacks.delete(callback) })
    spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    const emit = (frame: any) => { for (const callback of [...callbacks]) callback(frame) }
    const replay = (uuid: string) => emit({ type: 'user', uuid, isReplay: true, message: { role: 'user', content: 'replayed' } })
    const snapshot = (client: ReturnType<typeof makeClientSocket>) => client.sent.map(raw => JSON.parse(raw)).findLast(msg => msg.type === 'input_turn_snapshot')
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'run' }))
    await flushMicrotasks(30)
    emit({ type: 'system', subtype: 'input_turn_start', message_uuids: ['a', 'merged'] })
    replay('a')
    handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
    expect(snapshot(ws)?.messageUuids).toEqual(['a', 'merged'])
    handleWebSocket.close(ws, 1006, 'client reconnecting')
    replay('b')
    const reconnect = makeClientSocket(sessionId)
    handleWebSocket.open(reconnect)
    expect(snapshot(reconnect)?.messageUuids).toEqual(['b'])
    emit({ type: 'result', subtype: 'success', is_error: false })
    handleWebSocket.message(reconnect, JSON.stringify({ type: 'sync_state' }))
    expect(snapshot(reconnect)?.messageUuids).toEqual([])
  })

  it.each([false, true])('completes A and then stopped B in CLI order (client reconnected: %s)', async reconnected => {
    const sessionId = crypto.randomUUID()
    let ws = makeClientSocket(sessionId)
    const callbacks = new Set<(frame: any) => void>()
    const uuids: string[] = []
    const emit = (frame: any) => { for (const callback of [...callbacks]) callback(frame) }
    const start = (id: string) => emit({ type: 'system', subtype: 'input_turn_start', message_uuids: [id] })
    const send = (content: string) => handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content }))
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => { callbacks.add(callback) })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_sid, callback) => { callbacks.delete(callback) })
    spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Fixture')
    spyOn(conversationService, 'sendMessage').mockImplementation(async (_sid, _text, _files, options) => {
      uuids.push(options!.messageUuid!)
      options?.onCommitted?.()
      return true
    })

    handleWebSocket.open(ws)
    send('A')
    await flushMicrotasks(30)
    start(uuids[0]!)
    send('B')
    await flushMicrotasks(30)
    expect(uuids).toHaveLength(2)
    if (reconnected) {
      handleWebSocket.close(ws, 1006, 'client reconnecting')
      ws = makeClientSocket(sessionId)
      handleWebSocket.open(ws)
    }
    ws.sent.length = 0
    emit({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 1, output_tokens: 1 } })
    start(uuids[1]!)
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    emit({ type: 'result', subtype: 'error', is_error: true, result: 'Interrupted', usage: { input_tokens: 2, output_tokens: 2 } })

    expect(ws.sent.map(raw => JSON.parse(raw)).filter(msg => ['input_turn_start', 'message_complete', 'error'].includes(msg.type))).toEqual([
      { type: 'message_complete', usage: { input_tokens: 1, output_tokens: 1 } },
      { type: 'input_turn_start', messageUuids: [uuids[1]] },
      { type: 'message_complete', usage: { input_tokens: 2, output_tokens: 2 } },
    ])
  })

  it.each(['late start', 'empty batch', 'runtime exit', 'idle', 'Stop', 'Stop before start is observed', 'Stop between batches', 'held result followed by B', 'held result followed by a background batch', 'forced Stop', 'clear', 'restart'])('keeps IM receipt ownership across %s', async boundary => {
    const sessionId = crypto.randomUUID()
    let ws = makeClientSocket(sessionId)
    Object.assign(ws.data, { replyOwner: 'fixture-owner', powerActivityLeaseAuthorized: true })
    const callbacks = new Set<(frame: any) => void>()
    const uuids: string[] = []
    const emit = (frame: any) => { for (const callback of [...callbacks]) callback(frame) }
    const start = (uuid: string) => emit({ type: 'system', subtype: 'input_turn_start', message_uuids: [uuid] })
    const result = (isError = false) => emit({ type: 'result', subtype: isError ? 'error' : 'success', is_error: isError, result: isError ? 'fixture exit or interrupt' : 'done' })
    const request = (frame: object) => handleWebSocket.message(ws, JSON.stringify(frame))
    const syncReceipts = () => {
      ws.sent.length = 0
      request({ type: 'sync_state' })
      return ws.sent.map(raw => JSON.parse(raw)).filter(frame => frame.type === 'input_committed').map(frame => frame.replyAnchor)
    }
    let running = true
    spyOn(conversationService, 'hasSession').mockImplementation(() => running)
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => { callbacks.add(callback) })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_sid, callback) => { callbacks.delete(callback) })
    spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue(process.env.TMPDIR || '/tmp')
    spyOn(conversationService, 'getSessionPermissionMode').mockReturnValue('default')
    spyOn(conversationService, 'stopSession').mockImplementation(() => { running = false; callbacks.clear() })
    spyOn(conversationService, 'clearOutputCallbacks').mockImplementation(() => { callbacks.clear() })
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Fixture')
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
    spyOn(sessionService, 'shouldPersistSession').mockReturnValue(false)
    spyOn(conversationService, 'sendMessage').mockImplementation(async (_sid, _text, _files, options) => {
      uuids.push(options!.messageUuid!)
      options?.onCommitted?.()
      return true
    })

    handleWebSocket.open(ws)
    request({ type: 'user_message', content: 'A', replyAnchor: 'thread-a' })
    await flushMicrotasks(30)
    if (boundary === 'empty batch') emit({ type: 'system', subtype: 'input_turn_start', message_uuids: [] })
    else if (boundary !== 'late start' && boundary !== 'Stop before start is observed') start(uuids[0]!)
    if (boundary === 'held result followed by a background batch') {
      emit({ type: 'system', subtype: 'input_turn_start', message_uuids: [] })
      result()
      emit({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
      expect(getSessionTurnState(sessionId)).toBe('idle')
      expect(syncReceipts()).toEqual([])
      return
    }
    request({ type: 'user_message', content: 'B', replyAnchor: 'thread-b' })
    await flushMicrotasks(30)
    expect(uuids).toHaveLength(2)
    expect(syncReceipts()).toEqual(['thread-a', 'thread-b'])

    if (boundary === 'held result followed by B') {
      start(uuids[1]!)
      handleWebSocket.close(ws, 1006, 'client reconnecting')
      ws = makeClientSocket(sessionId)
      Object.assign(ws.data, { replyOwner: 'fixture-owner', powerActivityLeaseAuthorized: true })
      handleWebSocket.open(ws)
      expect(ws.sent.map(raw => JSON.parse(raw)).filter(frame => frame.type === 'input_committed').map(frame => frame.replyAnchor)).toEqual(['thread-b'])
      result()
      expect(getSessionTurnState(sessionId)).toBe('idle')
      expect(syncReceipts()).toEqual([])
      return
    }
    if (boundary === 'runtime exit') {
      running = false // ConversationService removes the exited runtime before dispatching this result.
      result(true)
      expect(getSessionTurnState(sessionId)).toBe('idle')
      expect(syncReceipts()).toEqual([])
      return
    }
    if (boundary === 'clear') {
      const clear = spyOn(sessionService, 'clearSessionTranscript').mockResolvedValue()
      request({ type: 'user_message', content: '/clear' })
      await flushMicrotasks(30)
      expect(clear).toHaveBeenCalled()
      expect(syncReceipts()).toEqual([])
      return
    }
    if (boundary === 'restart') {
      spyOn(conversationService, 'getPendingPermissionToolName').mockReturnValue('ExitPlanMode')
      spyOn(conversationService, 'respondToPermission').mockReturnValue(true)
      const restart = spyOn(conversationService, 'startSession').mockImplementation(async () => { running = true })
      spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({
        filePath: '/tmp/fixture.jsonl', projectDir: '/tmp', workDir: '/tmp', transcriptMessageCount: 0,
        customTitle: null, runtimeProviderId: 'deepseek', runtimeModelId: 'deepseek-v4-pro',
      })
      spyOn(sessionService, 'appendSessionMetadata').mockResolvedValue(undefined)
      request({ type: 'permission_response', requestId: 'plan', allowed: true, runtimeOverride: { providerId: null, modelId: 'claude-sonnet-5' } })
      await flushMicrotasks(30)
      expect(conversationService.sendInterrupt).toHaveBeenCalledTimes(1)
      expect(conversationService.sendInterrupt).toHaveBeenCalledWith(sessionId, 'lead-only')
      for (const frame of interruptedPlanFrames()) emit(frame)
      for (let attempt = 0; attempt < 20 && !restart.mock.calls.length; attempt++) await Bun.sleep(5)
      await flushMicrotasks(30)
      expect(restart).toHaveBeenCalledTimes(1)
      expect(syncReceipts()).toEqual([])
      return
    }

    if (boundary === 'forced Stop') {
      const timeout = mockTimeout(() => 1)
      request({ type: 'stop_generation' })
      const force = timeout.mock.calls.find(([, delay]) => delay === 3_000)?.[0]
      expect(force).toBeDefined()
      force?.()
      expect(getSessionTurnState(sessionId)).toBe('idle')
      expect(syncReceipts()).toEqual([])
      return
    }
    if (boundary === 'empty batch') {
      result()
      expect(syncReceipts()).toEqual(['thread-a', 'thread-b'])
      start(uuids[0]!)
    }
    const stop = boundary === 'Stop' || boundary === 'Stop before start is observed'
    if (stop) request({ type: 'stop_generation' })
    if (boundary === 'late start' || boundary === 'Stop before start is observed') start(uuids[0]!)
    result(stop)
    if (boundary === 'idle') emit({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
    expect(getSessionTurnState(sessionId)).toBe('running')
    expect(syncReceipts()).toEqual(['thread-b'])
    if (boundary === 'Stop between batches') {
      const timeout = mockTimeout(() => 1)
      request({ type: 'stop_generation' })
      const force = timeout.mock.calls.find(([, delay]) => delay === 3_000)?.[0]
      force?.()
      expect(conversationService.stopSession).not.toHaveBeenCalled()
    }
    start(uuids[1]!)
    emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'B output' }] } })
    expect(ws.sent.map(raw => JSON.parse(raw))).toContainEqual({ type: 'content_delta', text: 'B output' })
    result()
    expect(getSessionTurnState(sessionId)).toBe('idle')
    expect(syncReceipts()).toEqual([])
  })

  it('cancels a queued scheduled delivery without attributing the interrupted batch to it', async () => {
    const sessionId = crypto.randomUUID()
    const ws = makeClientSocket(sessionId)
    const callbacks = new Set<(frame: any) => void>()
    const emit = (frame: any) => { for (const callback of [...callbacks]) callback(frame) }
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => { callbacks.add(callback) })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_sid, callback) => { callbacks.delete(callback) })
    spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    spyOn(conversationService, 'requestControl').mockResolvedValue({ status: 'queued' })
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Fixture')

    handleWebSocket.open(ws)
    await submitScheduledTaskTurn(sessionId, 'Scheduled input', {
      messageId: 'scheduled-delivery', serverHost: '127.0.0.1', serverPort: 0,
      scheduledTask: { taskId: 'task', runId: 'run', scheduledFor: '2026-01-01T00:00:00Z', taskName: 'Fixture' },
    })
    emit({ type: 'system', subtype: 'input_turn_start', message_uuids: [] })
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    emit({ type: 'result', subtype: 'error', is_error: true, result: 'Interrupted' })

    expect(getSessionTurnState(sessionId)).toBe('idle')
    const complete = ws.sent.map(raw => JSON.parse(raw)).find(frame => frame.type === 'message_complete')
    expect(complete).toBeDefined()
    expect(complete.scheduledTask).toBeUndefined()
  })

  it('keeps consecutive Stop results ordered before a third replacement turn', async () => {
    const sessionId = `stop-replacement-consecutive-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const outputCallbacks = new Set<(cliMsg: any) => void>()
    const sentUuids: string[] = []
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.add(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_sid, callback) => {
      outputCallbacks.delete(callback)
    })
    spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    spyOn(conversationService, 'sendMessage').mockImplementation(
      async (_sid, _content, _attachments, options) => {
        sentUuids.push(options?.messageUuid ?? '')
        options?.onCommitted?.()
        return true
      },
    )
    const requestControl = spyOn(conversationService, 'requestControl').mockResolvedValue({})
    spyOn(sessionService, 'appendSessionTaskNotification').mockResolvedValue()

    const emit = (event: any) => {
      for (const callback of [...outputCallbacks]) callback(event)
    }
    const sendTurn = async () => {
      handleWebSocket.message(ws, JSON.stringify({
        type: 'user_message',
        content: 'Same prompt across every turn',
      }))
      await flushMicrotasks(30)
    }

    handleWebSocket.open(ws)
    await sendTurn()
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    await sendTurn()
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    await sendTurn()
    ws.sent.length = 0

    for (let index = 0; index < 2; index++) {
      emit({
        type: 'result',
        subtype: 'error',
        is_error: true,
        result: 'Interrupted',
        usage: { input_tokens: 0, output_tokens: 0 },
      })
    }
    emit({
      type: 'user',
      isReplay: true,
      uuid: sentUuids[1],
      message: { role: 'user', content: 'Same prompt across every turn' },
    })
    emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'agent-before-third-boundary',
      tool_use_id: 'agent-before-third-boundary-tool',
      description: 'Agent before third boundary',
      task_type: 'local_agent',
    })
    await flushMicrotasks()

    expect(ws.sent.map((payload) => JSON.parse(payload))).not.toContainEqual(
      expect.objectContaining({ type: 'message_complete' }),
    )
    expect(requestControl).toHaveBeenCalledWith(sessionId, {
      subtype: 'stop_task',
      task_id: 'agent-before-third-boundary',
    }, 3_000)

    emit({
      type: 'user',
      isReplay: true,
      uuid: sentUuids[2],
      message: { role: 'user', content: 'Same prompt across every turn' },
    })
    emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      usage: { input_tokens: 1, output_tokens: 1 },
    })
    await flushMicrotasks()

    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'message_complete',
      usage: { input_tokens: 1, output_tokens: 1 },
    })
  })

  it('does not wait for an interrupted result when the old runtime is already gone', async () => {
    const sessionId = `stop-replacement-no-runtime-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const outputCallbacks = new Set<(cliMsg: any) => void>()
    let cliRunning = false
    let replacementUuid = ''
    spyOn(conversationService, 'hasSession').mockImplementation(() => cliRunning)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.add(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_sid, callback) => {
      outputCallbacks.delete(callback)
    })
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    spyOn(conversationService, 'sendMessage').mockImplementation(
      async (_sid, _content, _attachments, options) => {
        replacementUuid = options?.messageUuid ?? ''
        options?.onCommitted?.()
        return true
      },
    )
    const requestControl = spyOn(conversationService, 'requestControl').mockResolvedValue({})

    handleWebSocket.open(ws)
    __markActiveTurnForTests(sessionId)
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))

    cliRunning = true
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: 'Replacement on a fresh runtime',
    }))
    await flushMicrotasks(30)
    const replay = {
      type: 'user',
      isReplay: true,
      uuid: replacementUuid,
      message: { role: 'user', content: 'Replacement on a fresh runtime' },
    }
    for (const callback of [...outputCallbacks]) callback(replay)
    const agentStart = {
      type: 'system',
      subtype: 'task_started',
      task_id: 'fresh-runtime-agent',
      tool_use_id: 'fresh-runtime-agent-tool',
      description: 'Fresh runtime Agent',
      task_type: 'local_agent',
    }
    for (const callback of [...outputCallbacks]) callback(agentStart)
    await flushMicrotasks()

    expect(requestControl).not.toHaveBeenCalled()
  })

  it('uses a matching local slash command as the replacement boundary', async () => {
    const sessionId = `stop-replacement-local-command-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const outputCallbacks = new Set<(cliMsg: any) => void>()
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.add(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_sid, callback) => {
      outputCallbacks.delete(callback)
    })
    spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    spyOn(conversationService, 'sendMessage').mockImplementation(
      async (_sid, _content, _attachments, options) => {
        options?.onCommitted?.()
        return true
      },
    )
    const requestControl = spyOn(conversationService, 'requestControl').mockResolvedValue({})

    const emit = (event: any) => {
      for (const callback of [...outputCallbacks]) callback(event)
    }

    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: 'Interrupted before a local command',
    }))
    await flushMicrotasks(30)
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: '/goal clear',
    }))
    await flushMicrotasks(30)
    ws.sent.length = 0

    emit({
      type: 'result',
      subtype: 'error',
      is_error: true,
      result: 'Interrupted',
      usage: { input_tokens: 0, output_tokens: 0 },
    })
    emit({
      type: 'system',
      subtype: 'local_command',
      content: '<command-name>/goal</command-name>\n<command-args>clear</command-args>',
    })
    emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'agent-after-local-command-boundary',
      tool_use_id: 'agent-after-local-command-boundary-tool',
      description: 'Agent after local command boundary',
      task_type: 'local_agent',
    })
    emit({
      type: 'system',
      subtype: 'local_command_output',
      content: '<local-command-stdout>Goal cleared.</local-command-stdout>',
    })
    emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      usage: { input_tokens: 0, output_tokens: 0 },
    })
    await flushMicrotasks()

    expect(requestControl).not.toHaveBeenCalledWith(sessionId, {
      subtype: 'stop_task',
      task_id: 'agent-after-local-command-boundary',
    }, 3_000)
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'system_notification',
      subtype: 'goal_event',
      message: 'Goal cleared.',
      data: expect.objectContaining({
        action: 'cleared',
      }),
    })
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'message_complete',
      usage: { input_tokens: 0, output_tokens: 0 },
    })
  })

  it.each(['success', 'failure'])('settles /compact after stopping a pending question (%s)', async (outcome) => {
    const sessionId = `stop-question-compact-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const outputCallbacks = new Set<(cliMsg: any) => void>()
    const sentUuids: string[] = []
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.add(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_sid, callback) => {
      outputCallbacks.delete(callback)
    })
    spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    spyOn(conversationService, 'sendMessage').mockImplementation(
      async (_sid, _content, _attachments, options) => {
        sentUuids.push(options?.messageUuid ?? '')
        options?.onCommitted?.()
        return true
      },
    )
    const emit = (event: any) => {
      for (const callback of [...outputCallbacks]) callback(event)
    }
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Ask me A or B' }))
    await flushMicrotasks(30)
    emit({ type: 'control_request', request_id: 'question', request: {
      subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'question-tool',
      input: { questions: [{ question: 'A or B?', header: 'Choice', options: [
        { label: 'A', description: 'A' }, { label: 'B', description: 'B' },
      ], multiSelect: false }] },
    } })
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    emit({ type: 'control_cancel_request', request_id: 'question' })
    emit({ type: 'result', subtype: 'error', is_error: true, result: 'Interrupted' })
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: '/compact' }))
    await flushMicrotasks(30)
    ws.sent.length = 0
    // A bare compacting status is not an acknowledgement of the new turn.
    emit({ type: 'system', subtype: 'status', status: 'compacting' })
    expect(ws.sent).toHaveLength(0)
    emit({ type: 'system', subtype: 'local_command', uuid: sentUuids[1],
      content: '<command-name>/compact</command-name>' })
    emit({ type: 'system', subtype: 'status', status: 'compacting' })
    if (outcome === 'success') {
      emit({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 1234 } })
      emit({ type: 'user', message: { role: 'user', content: 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\nSummary: canceled question' } })
    } else {
      emit({ type: 'system', subtype: 'local_command_output', content: '<local-command-stderr>Compaction failed</local-command-stderr>' })
    }
    const result = { type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 1, output_tokens: 1 } }
    emit(result)
    await flushMicrotasks()
    expect(getSessionTurnState(sessionId)).toBe('idle')
    expect(ws.sent.map(payload => JSON.parse(payload))).toContainEqual({
      type: 'message_complete', usage: { input_tokens: 1, output_tokens: 1 },
    })
    if (outcome === 'success') {
      expect(ws.sent.map(payload => JSON.parse(payload))).toContainEqual(expect.objectContaining({
        type: 'system_notification', subtype: 'compact_boundary',
      }))
    } else {
      expect(ws.sent.map(payload => JSON.parse(payload))).toContainEqual({ type: 'content_delta', text: 'Compaction failed' })
    }
    // A duplicate completion cannot leave admission busy; the next ordinary
    // message uses its own UUID replay and completes normally.
    emit(result)
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Continue after compact' }))
    await flushMicrotasks(30)
    expect(getSessionTurnState(sessionId)).toBe('running')
    emit({ type: 'user', isReplay: true, uuid: sentUuids[2], message: { role: 'user', content: 'Continue after compact' } })
    emit({ ...result })
    await flushMicrotasks()
    expect(getSessionTurnState(sessionId)).toBe('idle')
  })

  it('completes a local slash replacement after Agent control failure kills the runtime', async () => {
    const sessionId = `stop-replacement-local-command-agent-failure-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const outputCallbacks = new Set<(cliMsg: any) => void>()
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.add(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_sid, callback) => {
      outputCallbacks.delete(callback)
    })
    spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    spyOn(conversationService, 'sendMessage').mockImplementation(
      async (_sid, _content, _attachments, options) => {
        options?.onCommitted?.()
        return true
      },
    )
    const requestControl = spyOn(conversationService, 'requestControl').mockRejectedValue(
      new Error('Agent control channel failed'),
    )
    spyOn(sessionService, 'appendSessionTaskNotification').mockResolvedValue()

    const emit = (event: any) => {
      for (const callback of [...outputCallbacks]) callback(event)
    }

    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: 'Interrupt a foreground turn with an Agent',
    }))
    await flushMicrotasks(30)
    emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'agent-before-control-failure',
      tool_use_id: 'agent-before-control-failure-tool',
      description: 'Agent whose control channel fails',
      task_type: 'local_agent',
    })

    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    await flushMicrotasks(30)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: '/goal clear',
    }))
    await flushMicrotasks(30)
    ws.sent.length = 0

    emit({
      type: 'system',
      subtype: 'local_command',
      content: '<command-name>/goal</command-name>\n<command-args>clear</command-args>',
    })
    emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'agent-after-control-failure-boundary',
      tool_use_id: 'agent-after-control-failure-boundary-tool',
      description: 'Agent owned by the local command replacement',
      task_type: 'local_agent',
    })
    emit({
      type: 'system',
      subtype: 'local_command_output',
      content: '<local-command-stdout>Goal cleared.</local-command-stdout>',
    })
    emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      usage: { input_tokens: 0, output_tokens: 0 },
    })
    await flushMicrotasks(30)

    expect(requestControl).toHaveBeenCalledWith(sessionId, {
      subtype: 'stop_task',
      task_id: 'agent-before-control-failure',
    }, 3_000)
    expect(requestControl).not.toHaveBeenCalledWith(sessionId, {
      subtype: 'stop_task',
      task_id: 'agent-after-control-failure-boundary',
    }, 3_000)
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'message_complete',
      usage: { input_tokens: 0, output_tokens: 0 },
    })
  })

  it('arms idle cleanup after an Agent force-kill removes the cancelled turn', async () => {
    const sessionId = `stop-agent-force-kill-disconnect-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const setTimeoutSpy = mockTimeout(() => 1)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    const output = mockSessionOutput()
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    spyOn(conversationService, 'requestControl').mockRejectedValue(
      new Error('Agent control channel failed'),
    )
    spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    spyOn(sessionService, 'appendSessionTaskNotification').mockResolvedValue()

    handleWebSocket.open(ws)
    __markActiveTurnForTests(sessionId)
    output.emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'force-kill-disconnect-agent',
      tool_use_id: 'force-kill-disconnect-agent-tool',
      task_type: 'local_agent',
      description: 'Force runtime exit before renderer disconnects',
    })

    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    await flushMicrotasks(30)
    handleWebSocket.close(ws, 1006, 'renderer closed after force-kill')

    expect(setTimeoutSpy.mock.calls.some(([, delay]) => delay === 30_000)).toBe(true)
  })

  it('group Stop interrupts an idle live CLI to revoke queued collaboration work', () => {
    const sessionId = `stop-idle-collaboration-${crypto.randomUUID()}`
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    const interrupt = spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    stopSessionTurn(sessionId)
    expect(interrupt).toHaveBeenCalledTimes(1)
    expect(interrupt).toHaveBeenCalledWith(sessionId)
  })

  it('counts repeated Stop clicks once for the same foreground turn', async () => {
    const sessionId = `stop-replacement-same-turn-repeated-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const outputCallbacks = new Set<(cliMsg: any) => void>()
    mockTimeout(() => 1)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.add(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_sid, callback) => {
      outputCallbacks.delete(callback)
    })
    const sendInterrupt = spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    spyOn(conversationService, 'sendMessage').mockImplementation(
      async (_sid, _content, _attachments, options) => {
        options?.onCommitted?.()
        return true
      },
    )
    spyOn(conversationService, 'requestControl').mockResolvedValue({})
    spyOn(sessionService, 'appendSessionTaskNotification').mockResolvedValue()

    const emit = (event: any) => {
      for (const callback of [...outputCallbacks]) callback(event)
    }

    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: 'Interrupt this turn once',
    }))
    await flushMicrotasks(30)
    emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'agent-during-repeated-stop',
      tool_use_id: 'agent-during-repeated-stop-tool',
      task_type: 'local_agent',
      description: 'Keep the Agent stop control visible',
    })

    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    await flushMicrotasks(30)
    emit({
      type: 'result',
      subtype: 'error',
      is_error: true,
      result: 'Interrupted',
      usage: { input_tokens: 0, output_tokens: 0 },
    })
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: '/goal clear',
    }))
    await flushMicrotasks(30)
    ws.sent.length = 0

    emit({
      type: 'system',
      subtype: 'local_command',
      content: '<command-name>/goal</command-name>\n<command-args>clear</command-args>',
    })
    emit({
      type: 'system',
      subtype: 'local_command_output',
      content: '<local-command-stdout>Goal cleared.</local-command-stdout>',
    })
    emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      usage: { input_tokens: 0, output_tokens: 0 },
    })
    await flushMicrotasks(30)

    expect(sendInterrupt).toHaveBeenCalledTimes(1)
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'message_complete',
      usage: { input_tokens: 0, output_tokens: 0 },
    })
  })

  it('closes Agent activity after the main turn settled when the fallback removes the CLI session', async () => {
    const sessionId = `stop-agent-force-kill-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    let cliRunning = true
    const setTimeoutSpy = mockTimeout(() => 1)
    spyOn(conversationService, 'hasSession').mockImplementation(() => cliRunning)
    const output = mockSessionOutput()
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    spyOn(conversationService, 'sendInterrupt').mockImplementation(() => true)
    spyOn(conversationService, 'requestControl').mockImplementation(
      () => new Promise<Record<string, unknown>>(() => {}),
    )
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {
      cliRunning = false
    })
    const append = spyOn(sessionService, 'appendSessionTaskNotification').mockResolvedValue()

    handleWebSocket.open(ws)
    output.emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'force-killed-agent',
      tool_use_id: 'force-killed-agent-tool',
      description: 'Hung Agent',
      task_type: 'local_agent',
    })

    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    const expireForceKill = setTimeoutSpy.mock.calls[0]?.[0]
    expireForceKill?.()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    expect(stopSession).toHaveBeenCalledWith(sessionId)
    expect(append).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      taskId: 'force-killed-agent',
      toolUseId: 'force-killed-agent-tool',
      status: 'stopped',
    }))
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'system_notification',
      subtype: 'task_notification',
      data: expect.objectContaining({
        task_id: 'force-killed-agent',
        tool_use_id: 'force-killed-agent-tool',
        status: 'stopped',
      }),
    })
  })

  it('forwards background task stop requests to the CLI control channel', async () => {
    const sessionId = `stop-background-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const requestControl = spyOn(conversationService, 'requestControl').mockResolvedValue({})
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    handleWebSocket.open(ws)

    handleWebSocket.message(ws, JSON.stringify({
      type: 'stop_background_task',
      taskId: 'bash-task-1',
    }))
    await Promise.resolve()

    expect(requestControl).toHaveBeenCalledWith(sessionId, {
      subtype: 'stop_task',
      task_id: 'bash-task-1',
    })
  })

  it('reports a task-scoped failure when the CLI rejects a background stop', async () => {
    const sessionId = `stop-background-failed-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    spyOn(conversationService, 'requestControl').mockRejectedValue(new Error('Task is not running'))
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    handleWebSocket.open(ws)

    handleWebSocket.message(ws, JSON.stringify({
      type: 'stop_background_task',
      taskId: 'bash-task-1',
    }))
    await Promise.resolve()
    await Promise.resolve()

    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'background_task_stop_failed',
      taskId: 'bash-task-1',
      message: 'Task is not running',
    })
  })

  it('still reports a failure when a legacy CLI rejects with the plain not_found message', async () => {
    // Only the structured `{ reason: 'not_found' }` success converges. A CLI
    // without the idempotent stop keeps the explicit failure path — the
    // server never string-matches error text across the process boundary.
    const sessionId = `stop-background-legacy-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    spyOn(conversationService, 'requestControl')
      .mockRejectedValue(new Error('No task found with ID: bash-task-1'))
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    handleWebSocket.open(ws)

    handleWebSocket.message(ws, JSON.stringify({
      type: 'stop_background_task',
      taskId: 'bash-task-1',
    }))
    await Promise.resolve()
    await Promise.resolve()

    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'background_task_stop_failed',
      taskId: 'bash-task-1',
      message: 'No task found with ID: bash-task-1',
    })
  })

  it('converges a stale running entry when the CLI reports the task already gone', async () => {
    const sessionId = `stop-background-evicted-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    const output = mockSessionOutput()
    const requestControl = spyOn(conversationService, 'requestControl')
      .mockResolvedValue({ stopped: false, reason: 'not_found' })
    handleWebSocket.open(ws)

    // The client still shows the task as running from an earlier task_started.
    output.emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'bash-evicted-1',
      tool_use_id: 'bash-evicted-tool-1',
      description: 'Watch the release build',
      task_type: 'local_bash',
    })
    await flushMicrotasks()
    expect(activeBackgroundTaskIds.get(sessionId)?.has('bash-evicted-1')).toBe(true)
    ws.sent.length = 0

    handleWebSocket.message(ws, JSON.stringify({
      type: 'stop_background_task',
      taskId: 'bash-evicted-1',
    }))
    await flushMicrotasks()

    const sent = ws.sent.map((payload) => JSON.parse(payload))
    expect(sent.some((payload) => payload.type === 'background_task_stop_failed')).toBe(false)
    expect(sent).toContainEqual(expect.objectContaining({
      type: 'system_notification',
      subtype: 'task_notification',
      data: expect.objectContaining({
        task_id: 'bash-evicted-1',
        tool_use_id: 'bash-evicted-tool-1',
        status: 'stopped',
      }),
    }))
    // The task is untracked server-side, so reconnect snapshots no longer
    // list it as active and the terminal state survives a refresh.
    expect(activeBackgroundTaskIds.get(sessionId)?.has('bash-evicted-1') ?? false).toBe(false)
  })

  it('converges a history-only running task to stopped when no CLI process exists', async () => {
    // A session run by an exited (or external) CLI has no process to ask, so a
    // task its history still shows as running is stopped locally, not reported
    // as "CLI session is not running".
    const sessionId = `stop-background-no-cli-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    spyOn(conversationService, 'hasSession').mockReturnValue(false)
    const requestControl = spyOn(conversationService, 'requestControl')
      .mockRejectedValue(new Error('CLI session is not running'))
    const append = spyOn(sessionService, 'appendSessionTaskNotification').mockResolvedValue()
    handleWebSocket.open(ws)
    ws.sent.length = 0

    handleWebSocket.message(ws, JSON.stringify({
      type: 'stop_background_task',
      taskId: 'bdlrow0cg',
    }))
    await flushMicrotasks()

    expect(requestControl).not.toHaveBeenCalled()
    expect(append).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      taskId: 'bdlrow0cg',
      status: 'stopped',
    }))
    const sent = ws.sent.map((payload) => JSON.parse(payload))
    expect(sent.some((payload) => payload.type === 'background_task_stop_failed')).toBe(false)
    expect(sent).toContainEqual(expect.objectContaining({
      type: 'system_notification',
      subtype: 'task_notification',
      data: expect.objectContaining({ task_id: 'bdlrow0cg', status: 'stopped' }),
    }))
  })

  it('rejects malformed background task ids without throwing from the async handler', async () => {
    const ws = makeClientSocket(`stop-background-invalid-${crypto.randomUUID()}`)
    const requestControl = spyOn(conversationService, 'requestControl').mockResolvedValue({})

    handleWebSocket.message(ws, JSON.stringify({
      type: 'stop_background_task',
      taskId: 42,
    }))
    await Promise.resolve()

    expect(requestControl).not.toHaveBeenCalled()
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'background_task_stop_failed',
      taskId: '',
      message: 'Background task id is required',
    })
  })

  it('persists terminal task notifications before forwarding them to the client', async () => {
    const sessionId = `task-notification-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    const output = mockSessionOutput()
    const append = spyOn(sessionService, 'appendSessionTaskNotification').mockResolvedValue()

    handleWebSocket.open(ws)
    ws.sent.length = 0

    const completed = {
      type: 'system',
      subtype: 'task_notification',
      uuid: 'terminal-task-event-1',
      task_id: 'agent-task-1',
      tool_use_id: 'agent-tool-1',
      status: 'completed',
      summary: 'Background task completed',
      timestamp: '2026-07-18T00:01:00.000Z',
    }
    output.emit(completed)
    await Promise.resolve()
    await Promise.resolve()

    expect(append).toHaveBeenCalledTimes(1)
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'system_notification',
      subtype: 'task_notification',
      data: completed,
    })

    // A running notification is UI activity, not a terminal state that should
    // be restored after restart. It must forward without another persistence.
    const running = {
      ...completed,
      uuid: 'running-task-event-1',
      status: 'running',
    }
    output.emit(running)

    expect(append).toHaveBeenCalledTimes(1)
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'system_notification',
      subtype: 'task_notification',
      data: running,
    })
  })

  it('replays a missed attachment rejection only for the original pending question', async () => {
    const sessionId = crypto.randomUUID()
    const first = makeClientSocket(sessionId)
    const next = makeClientSocket(sessionId)
    const sessions = (conversationService as any).sessions
    const question = { toolName: 'AskUserQuestion', input: {}, autoAnswerCancelled: true }
    const requests = new Map([['q', question]])
    const send = mock(() => { throw new Error('receipt lost') })
    sessions.set(sessionId, { pendingPermissionRequests: requests, sdkSocket: { send }, outputCallbacks: [] })
    const image = Promise.withResolvers<never>()
    spyOn(conversationService, 'materializePermissionAttachments').mockResolvedValue([]).mockReturnValueOnce(image.promise)
    const answer = {
      type: 'permission_response', requestId: 'q', allowed: true, attachmentAttemptId: 'upload-1', inputAttemptId: 'answer-1',
      attachments: [{ type: 'image', name: 'blue.png', data: 'data:image/png;base64,YQ==' }],
    }
    const sync = () => {
      next.sent.length = 0
      handleWebSocket.message(next, JSON.stringify({ type: 'sync_state' }))
      return next.sent.map(raw => JSON.parse(raw)).find(frame => frame.type === 'permission_request')
    }
    try {
      handleWebSocket.message(first, JSON.stringify(answer))
      expect(sync().rejectedAttachmentAttemptId).toBeNull()
      image.reject(new Error('image failed while disconnected'))
      await flushMicrotasks()
      expect(sync()).toMatchObject({ requestId: 'q', rejectedAttachmentAttemptId: 'upload-1' })
      expect(JSON.parse(first.sent.at(-1)!)).toMatchObject({
        approvalOutcome: 'rejected', attachmentAttemptId: 'upload-1', inputAttemptId: 'answer-1',
      })
      expect(sync().rejectedAttachmentAttemptId).toBe('upload-1')
      expect(send).not.toHaveBeenCalled()
      requests.set('q', { ...question, input: {} })
      expect(sync().rejectedAttachmentAttemptId).toBeNull()
      requests.set('q', question)
      handleWebSocket.message(next, JSON.stringify({ ...answer, attachmentAttemptId: 'upload-2', inputAttemptId: 'answer-2' }))
      await flushMicrotasks()
      expect(JSON.parse(next.sent.at(-1)!)).toMatchObject({ approvalOutcome: 'uncertain', inputAttemptId: 'answer-2' })
      expect(sync()).toMatchObject({ submitting: true, rejectedAttachmentAttemptId: null })
      expect(send).toHaveBeenCalledTimes(1)
    } finally {
      sessions.delete(sessionId)
    }
  })

  it.each(['prepare', 'before receipt', 'after receipt'] as const)(
    'classifies an attached question failure at %s and permits only a safe retry', async failure => {
      const sessionId = crypto.randomUUID()
      const ws = makeClientSocket(sessionId)
      const sessions = (conversationService as any).sessions
      const requestId = 'question'
      let attempts = 0
      const received: unknown[] = []
      sessions.set(sessionId, {
        pendingPermissionRequests: new Map([[requestId, { toolName: 'AskUserQuestion', input: {}, autoAnswerCancelled: true }]]),
        outputCallbacks: [],
        sdkSocket: { send(line: string) {
          attempts++
          if (failure !== 'before receipt') received.push(JSON.parse(line))
          if (failure !== 'prepare') throw new Error('send failed')
        } },
      })
      const prepare = spyOn(conversationService, 'materializePermissionAttachments').mockResolvedValue([])
      if (failure === 'prepare') prepare.mockRejectedValueOnce(new Error('image failed'))
      const answer = JSON.stringify({
        type: 'permission_response', requestId, allowed: true, updatedInput: { answers: { Which: 'blue' } },
        attachments: [{ type: 'image', name: 'blue.png', data: 'data:image/png;base64,YQ==' }],
      })
      try {
        handleWebSocket.message(ws, answer)
        await flushMicrotasks()
        expect(attempts).toBe(failure === 'prepare' ? 0 : 1)
        expect(received).toHaveLength(failure === 'after receipt' ? 1 : 0)
        expect(JSON.parse(ws.sent.at(-1)!)).toMatchObject({
          type: 'error', requestId, permissionType: 'tool',
          code: failure === 'prepare' ? 'ATTACHMENT_PROCESSING_FAILED' : 'PERMISSION_RESPONSE_UNCERTAIN',
          approvalOutcome: failure === 'prepare' ? 'rejected' : 'uncertain',
        })
        const other = makeClientSocket(sessionId)
        handleWebSocket.message(other, JSON.stringify({ type: 'sync_state' }))
        const replay = other.sent.map(line => JSON.parse(line)).find(frame => frame.type === 'permission_request')
        expect(replay.requestId).toBe(requestId)
        expect(Boolean(replay.submitting)).toBe(failure !== 'prepare')
        handleWebSocket.message(other, answer)
        await flushMicrotasks()
        expect(attempts).toBe(1)
        expect(received).toHaveLength(failure === 'before receipt' ? 0 : 1)
        expect(conversationService.getPendingPermissionRequests(sessionId)).toHaveLength(failure === 'prepare' ? 0 : 1)
      } finally {
        sessions.delete(sessionId)
      }
    },
  )

  it.each(['accepted', 'uncertain'])('ignores a late image preparation failure after another answer is %s', async outcome => {
    const sessionId = crypto.randomUUID()
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    const image = Promise.withResolvers<never>()
    let pending = true
    spyOn(conversationService, 'getPendingPermissionToolName').mockImplementation(() => pending ? 'AskUserQuestion' : undefined)
    spyOn(conversationService, 'materializePermissionAttachments').mockReturnValue(image.promise)
    const send = spyOn(conversationService, 'respondToPermission').mockImplementation(() => {
      if (outcome === 'uncertain') throw new Error('send failed')
      pending = false
      return true
    })
    const answer = { type: 'permission_response', requestId: 'same', allowed: true }
    handleWebSocket.message(first, JSON.stringify({ ...answer, attachments: [{ type: 'image' }] }))
    handleWebSocket.message(second, JSON.stringify(answer))
    image.reject(new Error('late failure'))
    await flushMicrotasks()
    expect(send).toHaveBeenCalledTimes(1)
    expect(first.sent.map(raw => JSON.parse(raw)).some(frame => frame.approvalOutcome === 'rejected')).toBe(false)
  })

  it.each(['ready', 'failed'])('ignores a late %s attachment once the SDK owner has claimed the question', async outcome => {
    const sessionId = crypto.randomUUID()
    const ws = makeClientSocket(sessionId)
    const requestId = 'question'
    const sessions = (conversationService as any).sessions
    const question = { toolName: 'AskUserQuestion', input: {}, autoAnswerCancelled: true }
    const send = mock(() => { throw new Error('unknown delivery') })
    const image = Promise.withResolvers<[]>()
    const prepare = spyOn(conversationService, 'materializePermissionAttachments').mockReturnValue(image.promise)
    const answer = JSON.stringify({
      type: 'permission_response', requestId, allowed: true,
      attachmentAttemptId: 'late', attachments: [{ type: 'image' }],
    })
    sessions.set(sessionId, { pendingPermissionRequests: new Map([[requestId, question]]), sdkSocket: { send }, outputCallbacks: [] })
    try {
      handleWebSocket.message(ws, answer)
      expect(() => conversationService.respondToPermission(sessionId, requestId, true)).toThrow('unknown delivery')
      const respond = spyOn(conversationService, 'respondToPermission')
      if (outcome === 'failed') image.reject(new Error('late image error'))
      else image.resolve([])
      await flushMicrotasks()
      handleWebSocket.message(ws, answer)
      await flushMicrotasks()
      expect(prepare).toHaveBeenCalledTimes(1)
      expect(respond).not.toHaveBeenCalled()
      expect(send).toHaveBeenCalledTimes(1)
      expect(ws.sent).toEqual([])
    } finally {
      image.resolve([])
      sessions.delete(sessionId)
    }
  })

  it('ignores a computer-use decision sent on another session with the same request ID', () => {
    const ws = makeClientSocket('another-session')
    spyOn(computerUseApprovalService, 'getPendingRequests').mockReturnValue([])
    const resolve = spyOn(computerUseApprovalService, 'resolveApproval').mockReturnValue(true)
    handleWebSocket.message(ws, JSON.stringify({ type: 'computer_use_permission_response', requestId: 'same', response: {} }))
    expect(resolve).not.toHaveBeenCalled()
  })

  it('notifies the background scheduler when a tool permission is resolved', () => {
    const events: SessionTurnEvent[] = []
    const unsubscribe = observeSessionTurns(event => { events.push(event) })
    const ws = makeClientSocket('permission-scheduler')
    spyOn(conversationService, 'getPendingPermissionToolName').mockReturnValue('Read')
    const respond = spyOn(conversationService, 'respondToPermission').mockReturnValue(true)
    try {
      handleWebSocket.message(ws, JSON.stringify({ type: 'permission_response', requestId: 'approved', allowed: true }))
      expect(events).toEqual([{ type: 'output', sessionId: 'permission-scheduler', message: { type: 'control_response', request_id: 'approved' } }])
      respond.mockReturnValue(false)
      handleWebSocket.message(ws, JSON.stringify({ type: 'permission_response', requestId: 'stale', allowed: true }))
      expect(events).toHaveLength(1)
    } finally { unsubscribe() }
  })

  it('cancels an automatic question deadline when the client starts answering', () => {
    const ws = makeClientSocket('question-activity')
    const cancel = spyOn(conversationService, 'cancelAutoQuestionAnswer').mockImplementation(() => {})

    handleWebSocket.message(ws, JSON.stringify({
      type: 'ask_user_question_activity',
      requestId: 'question-1',
    }))

    expect(cancel).toHaveBeenCalledWith('question-activity', 'question-1')
  })

  it('reports an unavailable session reference without starting or reopening its inbox', async () => {
    const ws = makeClientSocket('invalid-reference-owner')
    const events: SessionTurnEvent[] = []
    const unsubscribe = observeSessionTurns(event => { events.push(event) })
    spyOn(sessionService, 'shouldPersistSession').mockReturnValue(false)
    spyOn(sessionService, 'getSessionSummary').mockResolvedValue(null)
    const send = spyOn(conversationService, 'sendMessage')
    try {
      handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Read it', sessionReferences: [{ sessionId: 'deleted-source' }] }))
      await flushMicrotasks()
      expect(ws.sent.map(payload => JSON.parse(payload))).toContainEqual(expect.objectContaining({ type: 'error', code: 'NOT_FOUND', message: 'Referenced session is unavailable: deleted-source' }))
      expect(send).not.toHaveBeenCalled()
      expect(events.some(event => event.type === 'user-input')).toBe(false)
    } finally { unsubscribe() }
  })

  it('broadcasts tool and Computer Use permission resolutions to every client', () => {
    const sessionId = `permission-resolution-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    spyOn(conversationService, 'getPendingPermissionToolName').mockReturnValue('Read')
    spyOn(conversationService, 'respondToPermission').mockReturnValue(true)
    spyOn(computerUseApprovalService, 'resolveApproval').mockReturnValue(true)
    spyOn(computerUseApprovalService, 'getPendingRequests').mockReturnValue([{ requestId: 'cu-1' }] as any)

    handleWebSocket.open(first)
    handleWebSocket.open(second)
    first.sent.length = 0
    second.sent.length = 0

    handleWebSocket.message(first, JSON.stringify({
      type: 'permission_response',
      requestId: 'permission-1',
      allowed: true,
    }))

    for (const ws of [first, second]) {
      expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
        type: 'permission_resolved',
        requestId: 'permission-1',
        permissionType: 'tool',
        allowed: true,
      })
      ws.sent.length = 0
    }

    handleWebSocket.message(second, JSON.stringify({
      type: 'computer_use_permission_response',
      requestId: 'cu-1',
      response: {
        granted: [],
        denied: [],
        flags: {
          clipboardRead: false,
          clipboardWrite: false,
          systemKeyCombos: false,
        },
        userConsented: false,
      },
    }))

    for (const ws of [first, second]) {
      expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
        type: 'permission_resolved',
        requestId: 'cu-1',
        permissionType: 'computer_use',
        allowed: false,
      })
    }
  })

  it('only confirms a saved runtime on reconnect if its provider is available', async () => {
    const ws = makeClientSocket(`saved-runtime-${crypto.randomUUID()}`)
    const launch = {
      filePath: '/tmp/saved.jsonl', projectDir: '/tmp', workDir: '/tmp',
      transcriptMessageCount: 1, customTitle: null,
      runtimeProviderId: 'deleted', runtimeModelId: 'old-model',
    }
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(launch)
    mockSavedDeepSeekProvider()
    const applied = () => ws.sent.map(payload => JSON.parse(payload)).filter(m => m.type === 'runtime_config_applied')
    handleWebSocket.open(ws)
    await flushMicrotasks()
    expect(applied()).toEqual([])

    launch.runtimeProviderId = 'deepseek'
    launch.runtimeModelId = 'deepseek-v4-pro'
    handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
    await flushMicrotasks()
    expect(applied()).toMatchObject([{ providerId: 'deepseek', modelId: 'deepseek-v4-pro' }])
  })

  it('does not repeat a selection acknowledgement when the reconnect read finishes late', async () => {
    const sessionId = `late-runtime-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const reading = deferred()
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null).mockImplementationOnce(async () => {
      await reading.promise
      return {
        filePath: '/tmp/saved.jsonl', projectDir: '/tmp', workDir: '/tmp',
        transcriptMessageCount: 1, customTitle: null,
        runtimeProviderId: null, runtimeModelId: 'old-model',
      }
    })
    spyOn(sessionService, 'appendSessionMetadata').mockResolvedValue()
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue('/tmp')
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'set_runtime_config', providerId: null, modelId: 'claude-opus-4-8',
    }))
    await __enqueueRuntimeTransitionForTests(sessionId, Promise.resolve())
    reading.resolve()
    await flushMicrotasks()
    const applied = ws.sent.map(payload => JSON.parse(payload)).filter(m => m.type === 'runtime_config_applied')
    expect(applied).toHaveLength(1)
    expect(applied[0]).toMatchObject({ modelId: 'claude-opus-4-8' })
  })

  it('acknowledges independent Claude modes across windows, restores saved modes and rejects unavailable models', async () => {
    const sessionId = `claude-modes-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    const launch = {
      filePath: '/tmp/claude-modes.jsonl', projectDir: '/tmp', workDir: '/tmp',
      transcriptMessageCount: 1, customTitle: null,
      runtimeProviderId: null, runtimeModelId: 'claude-opus-4-8',
    }
    spyOn(sessionService, 'getSessionLaunchInfo').mockImplementation(async () => launch)
    spyOn(sessionService, 'appendSessionMetadata').mockImplementation(async (_id, metadata) => { Object.assign(launch, metadata) })
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue('/tmp')
    spyOn(conversationService, 'hasSession').mockReturnValue(false)
    handleWebSocket.open(first)
    handleWebSocket.open(second)
    const select = { type: 'set_runtime_config', providerId: null, modelId: 'claude-opus-4-8', effortLevel: 'high' }
    const applied = (socket: typeof first) => socket.sent.map(payload => JSON.parse(payload)).filter(m => m.type === 'runtime_config_applied')
    let revision = 0
    for (const [claudeFastMode, ultracode] of [[false, false], [true, false], [true, true], [false, true]]) {
      handleWebSocket.message(first, JSON.stringify({ ...select, claudeFastMode, ultracode }))
      for (let attempt = 0; attempt < 30 && !(applied(second).at(-1)?.configVersion > revision); attempt++) {
        await Bun.sleep(5)
      }
      const ack = applied(second).at(-1)
      expect(ack).toMatchObject({ claudeFastMode, ultracode, effortLevel: 'high' })
      expect(ack.configVersion).toBeGreaterThan(revision)
      revision = ack.configVersion
      expect(launch).toMatchObject({ claudeFastMode, ultracode })
      expect(await getRuntimeSettings(sessionId)).toMatchObject({ claudeFastMode, ultracode, effort: 'high' })
    }
    second.sent.length = 0
    handleWebSocket.message(second, JSON.stringify({ type: 'sync_state' }))
    await Bun.sleep(10)
    expect(applied(second).at(-1)).toMatchObject({ configVersion: revision, claudeFastMode: false, ultracode: true })
    handleWebSocket.message(first, JSON.stringify({ ...select, modelId: 'claude-sonnet-4-6', claudeFastMode: true }))
    await Bun.sleep(10)
    expect(first.sent.map(p => JSON.parse(p))).toContainEqual(expect.objectContaining({ type: 'error', code: 'RUNTIME_CONFIG_INVALID' }))
    closeSessionConnection(sessionId)
    expect(await getRuntimeSettings(sessionId)).toMatchObject({ model: select.modelId, claudeFastMode: false, ultracode: true })
  })

  it('switches Fast mode on and off through WS, restarts the child, and restores metadata on reconnect', async () => {
    const sessionId = `fast-mode-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const launchInfo = {
      filePath: '/tmp/fast-mode.jsonl', projectDir: '/tmp', workDir: '/tmp',
      transcriptMessageCount: 0, customTitle: null,
      runtimeProviderId: 'openai-official', runtimeModelId: 'future-codex-model', openAIFastMode: false,
    }
    spyOn(sessionService, 'getSessionLaunchInfo').mockImplementation(async () => launchInfo)
    spyOn(sessionService, 'appendSessionMetadata').mockImplementation(async (_id, metadata) => { Object.assign(launchInfo, metadata) })
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue('/tmp')
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    const start = spyOn(conversationService, 'startSession').mockResolvedValue()
    for (const value of [true, false]) {
      handleWebSocket.open(ws)
      handleWebSocket.message(ws, JSON.stringify({ type: 'set_runtime_config', providerId: 'openai-official', modelId: 'future-codex-model', openAIFastMode: value }))
      for (let attempt = 0; attempt < 30 && start.mock.calls.length < (value ? 1 : 2); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      expect(start).toHaveBeenLastCalledWith(sessionId, '/tmp', expect.any(String), expect.objectContaining({ providerId: 'openai-official', openAIFastMode: value }))
      expect(launchInfo.openAIFastMode).toBe(value)
      expect(ws.sent.map(payload => JSON.parse(payload))).toContainEqual(expect.objectContaining({ type: 'runtime_config_applied', openAIFastMode: value }))
      closeSessionConnection(sessionId)
      expect((await getRuntimeSettings(sessionId)).openAIFastMode).toBe(value)
    }
  })

  it('rejects Fast toggles on started side chats instead of acknowledging a stale child env', async () => {
    const sessionId = `side-fast-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    spyOn(sideChatRegistry, 'getSideChat').mockReturnValue({
      sessionId, parentSessionId: 'parent-fast', cliSessionId: 'side-fast-cli',
      resumePath: '/tmp/side-fast.jsonl', resumeAt: 'boundary',
      createdAt: new Date().toISOString(), started: true, closed: false,
      launchInfo: {
        filePath: '/tmp/side-fast.jsonl', projectDir: '/tmp', workDir: '/tmp',
        transcriptMessageCount: 0, customTitle: null,
        runtimeProviderId: 'openai-official', runtimeModelId: 'gpt-6-sol', openAIFastMode: false,
      },
    })
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    const setModel = spyOn(conversationService, 'setModel').mockResolvedValue(true)
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_runtime_config', providerId: 'openai-official', modelId: 'gpt-6-sol', openAIFastMode: true }))
    for (let attempt = 0; attempt < 30 && ws.sent.length === 0; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(ws.sent.map(payload => JSON.parse(payload))).toContainEqual(expect.objectContaining({ type: 'error', code: 'SIDE_CHAT_RUNTIME_RESTART_UNAVAILABLE' }))
    expect(setModel).not.toHaveBeenCalled()
  })

  it('preserves OAuth Fast mode when ExitPlanMode only changes the model', async () => {
    const sessionId = `fast-plan-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const launchInfo = {
      filePath: '/tmp/fast-plan.jsonl', projectDir: '/tmp', workDir: '/tmp', transcriptMessageCount: 0,
      customTitle: null, runtimeProviderId: 'openai-official', runtimeModelId: 'gpt-6-sol', openAIFastMode: true,
    }
    spyOn(sessionService, 'getSessionLaunchInfo').mockImplementation(async () => launchInfo)
    spyOn(sessionService, 'appendSessionMetadata').mockResolvedValue()
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionToolName').mockReturnValue('ExitPlanMode')
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue('/tmp')
    spyOn(conversationService, 'setModel').mockResolvedValue(true)
    const respond = spyOn(conversationService, 'respondToPermission').mockReturnValue(true)
    const start = spyOn(conversationService, 'startSession').mockResolvedValue()
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'permission_response', requestId: 'fast-plan-permission', allowed: true,
      runtimeOverride: { providerId: 'openai-official', modelId: 'future-codex-model' },
    }))
    for (let attempt = 0; attempt < 30 && respond.mock.calls.length === 0; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect((await getRuntimeSettings(sessionId)).openAIFastMode).toBe(true)
    expect(start).not.toHaveBeenCalled()
    expect(respond).toHaveBeenCalled()
    expect(conversationService.setModel).toHaveBeenCalledWith(sessionId, 'future-codex-model', undefined, expect.any(AbortSignal))
  })

  it('does not accept a Fast mode flag on non-OAuth runtime selections', async () => {
    mockSavedDeepSeekProvider()
    const sessionId = `fast-other-provider-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({
      filePath: '/tmp/fast-other.jsonl', projectDir: '/tmp', workDir: '/tmp', transcriptMessageCount: 0,
      customTitle: null, runtimeProviderId: 'deepseek', runtimeModelId: 'deepseek-v4-flash',
    })
    spyOn(sessionService, 'appendSessionMetadata').mockResolvedValue()
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue('/tmp')
    spyOn(conversationService, 'hasSession').mockReturnValue(false)
    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_runtime_config', providerId: 'deepseek', modelId: 'deepseek-v4-flash', openAIFastMode: true }))
    for (let attempt = 0; attempt < 30 && !ws.sent.some(payload => JSON.parse(payload).type === 'runtime_config_applied'); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(await getRuntimeSettings(sessionId)).toMatchObject({ providerId: 'deepseek', openAIFastMode: false })
    expect(ws.sent.map(payload => JSON.parse(payload)).find(message => message.type === 'runtime_config_applied')?.openAIFastMode).toBeUndefined()
    expect(sessionService.appendSessionMetadata).toHaveBeenCalledWith(sessionId, expect.objectContaining({ openAIFastMode: false }))
  })

  it('preserves effort through a same-provider model-only plan approval and session restoration', async () => {
    mockSavedDeepSeekProvider()
    const sessionId = `plan-same-provider-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)

    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionToolName').mockReturnValue('ExitPlanMode')
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue('/tmp')
    spyOn(conversationService, 'setModel').mockResolvedValue(true)
    spyOn(conversationService, 'respondToPermission').mockReturnValue(true)
    const launchInfo = {
      filePath: '/tmp/plan-session.jsonl',
      projectDir: '/tmp',
      workDir: '/tmp',
      transcriptMessageCount: 0,
      customTitle: null,
      runtimeProviderId: 'deepseek',
      runtimeModelId: 'deepseek-v4-pro',
      effortLevel: 'high',
    }
    spyOn(sessionService, 'getSessionLaunchInfo').mockImplementation(async () => launchInfo)
    spyOn(sessionService, 'appendSessionMetadata').mockImplementation(async (_id, metadata) => {
      Object.assign(launchInfo, metadata)
    })
    const startSession = spyOn(conversationService, 'startSession').mockResolvedValue()
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {})

    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'permission_response',
      requestId: 'perm-plan-1',
      allowed: true,
      runtimeOverride: {
        providerId: 'deepseek',
        modelId: 'deepseek-v4-flash',
        grantId: 'discarded-fixture',
        runtimeRequestId: 'unrelated-to-plan',
      },
    }))
    await flushMicrotasks(30)

    expect(conversationService.setModel).toHaveBeenCalledWith(sessionId, 'deepseek-v4-flash', undefined, expect.any(AbortSignal))
    expect(conversationService.respondToPermission).toHaveBeenCalledWith(
      sessionId,
      'perm-plan-1',
      true,
      undefined,
      undefined,
      undefined,
      undefined,
    )
    expect(sessionService.appendSessionMetadata).toHaveBeenCalledWith(sessionId, {
      workDir: '/tmp',
      runtimeProviderId: 'deepseek',
      runtimeModelId: 'deepseek-v4-flash',
      effortLevel: 'high',
      openAIFastMode: false,
    })
    expect(startSession).not.toHaveBeenCalled()
    expect(stopSession).not.toHaveBeenCalled()
    expect(ws.sent.map(payload => JSON.parse(payload))).toContainEqual({
      type: 'runtime_config_applied',
      configVersion: 1,
      providerId: 'deepseek',
      modelId: 'deepseek-v4-flash',
      effortLevel: 'high',
      requestedConfig: { providerId: 'deepseek', modelId: 'deepseek-v4-flash' },
    })
    expect(await getRuntimeSettings(sessionId)).toMatchObject({ model: 'deepseek-v4-flash', effort: 'high' })
    closeSessionConnection(sessionId)
    expect(await getRuntimeSettings(sessionId)).toMatchObject({ model: 'deepseek-v4-flash', effort: 'high' })
  })

  it('rejects a deleted provider in side-chat plan approval before default fallback', async () => {
    const sessionId = `side-plan-provider-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    spyOn(sideChatRegistry, 'getSideChat').mockReturnValue({
      sessionId,
      parentSessionId: 'parent-plan',
      cliSessionId: 'side-plan-cli',
      resumePath: '/tmp/side-plan.jsonl',
      resumeAt: 'plan-boundary',
      createdAt: new Date().toISOString(),
      started: true,
      closed: false,
      launchInfo: {
        filePath: '/tmp/side-plan.jsonl',
        projectDir: '/tmp',
        workDir: '/tmp',
        transcriptMessageCount: 0,
        customTitle: null,
        runtimeProviderId: null,
        runtimeModelId: 'claude-sonnet-5',
      },
    })
    spyOn(conversationService, 'getPendingPermissionToolName').mockReturnValue('ExitPlanMode')
    const setModel = spyOn(conversationService, 'setModel').mockResolvedValue(true)
    const approve = spyOn(conversationService, 'respondToPermission').mockReturnValue(true)
    const listProviders = spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({
      providers: [], activeId: null, providerOrder: [],
    })

    handleWebSocket.message(ws, JSON.stringify({
      type: 'permission_response',
      requestId: 'side-plan-approval',
      inputAttemptId: 'side-attempt',
      allowed: true,
      runtimeOverride: { providerId: 'deleted-provider', modelId: 'old-model' },
    }))
    await flushMicrotasks()

    expect(ws.sent.map(payload => JSON.parse(payload))).toContainEqual(expect.objectContaining({
      type: 'error', code: 'SIDE_CHAT_RUNTIME_RESTART_UNAVAILABLE', inputAttemptId: 'side-attempt',
    }))
    expect(listProviders).not.toHaveBeenCalled()
    expect(setModel).not.toHaveBeenCalled()
    expect(approve).not.toHaveBeenCalled()
  })

  function openPlanApproval() {
    const sessionId = crypto.randomUUID()
    const requestId = crypto.randomUUID()
    const client = makeClientSocket(sessionId)
    const sdk = makeSdkSocket(sessionId, 'fixture')
    const sdkSend = spyOn(sdk, 'send').mockReturnValue(1)
    const sessions = (conversationService as unknown as { sessions: Map<string, object> }).sessions
    const session = (exitCode: number | null = null) => ({
      sdkToken: 'fixture', sdkSocket: null, pendingOutbound: [], outputCallbacks: [],
      cliRuntime: { cliRuntimeId: 'bundled' }, workDir: '/tmp', sdkMessages: [],
      proc: { exitCode, kill: mock(() => {}) },
      pendingPermissionRequests: new Map(), pendingControlRequests: new Map(),
    })
    const lead = session()
    sessions.set(sessionId, lead)
    const launch = {
      filePath: '/tmp/plan-session.jsonl', projectDir: '/tmp', workDir: '/tmp',
      transcriptMessageCount: 1, customTitle: null,
      runtimeProviderId: 'deepseek', runtimeModelId: 'deepseek-v4-pro',
    }
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(launch)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    const metadata = spyOn(sessionService, 'appendSessionMetadata').mockResolvedValue()
    const start = spyOn(conversationService, 'startSession').mockImplementation(async id => {
      sessions.set(id, session())
    })
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    const decision = {
      type: 'permission_response', requestId, allowed: true,
      runtimeOverride: { providerId: null, modelId: 'claude-sonnet-5' },
      permissionUpdates: [{ type: 'setMode', destination: 'session', mode: 'acceptEdits' }],
    }
    handleWebSocket.open(sdk)
    handleWebSocket.open(client)
    __markActiveTurnForTests(sessionId)
    handleWebSocket.message(sdk, JSON.stringify({
      type: 'control_request', request_id: requestId,
      request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: { plan: 'Test plan' } },
    }))
    expect(conversationService.getPendingPermissionToolName(sessionId, requestId)).toBe('ExitPlanMode')
    return {
      sessionId, requestId, sdk, sdkSend, client, metadata, start, send, decision, launch, sessions, lead,
      frames: () => client.sent.map(raw => JSON.parse(raw)),
      dispose: () => { sessions.delete(sessionId) },
    }
  }

  function interruptedPlanFrames() {
    return [{
      type: 'user', parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] },
    }, {
      type: 'result', subtype: 'success', is_error: false, result: '', stop_reason: 'tool_use',
    }]
  }

  function emitPlanInterruption(sdk: ReturnType<typeof makeSdkSocket>) {
    for (const frame of interruptedPlanFrames()) handleWebSocket.message(sdk, JSON.stringify(frame))
  }

  it.each(['automatic', 'legacy human', 'numbered human', 'ordinary'] as const)(
    'sends one SDK turn with trusted plan provenance after restart (%s)', async source => {
      const f = openPlanApproval()
      f.send.mockRestore()
      const content = source === 'ordinary' ? 'Review only.' : PLAN_EXECUTION_CONTINUE_MESSAGE
      try {
        handleWebSocket.message(f.client, JSON.stringify(f.decision))
        await flushMicrotasks(50)
        expect(f.sdkSend).toHaveBeenCalledTimes(2)
        if (source !== 'automatic') {
          handleWebSocket.message(f.client, JSON.stringify({
            type: 'user_message', content,
            ...(source !== 'legacy human' && { clientMessageId: 'manual', planExecution: true }),
          }))
        }
        emitPlanInterruption(f.sdk)
        await migrationMaintenance.drain()
        expect(f.start).toHaveBeenCalledTimes(1)
        expect(f.start.mock.calls[0]?.[3]?.resumeInterruptedTurn).toBe(false)

        // The follow-up waits for the replacement SDK. A late result, a
        // duplicate approval and reconnect must not enqueue another copy.
        const sdk = makeSdkSocket(f.sessionId, 'replacement')
        Object.assign(f.sessions.get(f.sessionId)!, { sdkToken: 'replacement' })
        const send = spyOn(sdk, 'send').mockReturnValue(1)
        handleWebSocket.open(sdk)
        handleWebSocket.message(f.sdk, JSON.stringify(interruptedPlanFrames()[1]))
        expect(f.sdk.close).toHaveBeenCalledWith(4003, 'Stale SDK token')
        handleWebSocket.message(f.client, JSON.stringify(f.decision))
        await migrationMaintenance.drain()
        handleWebSocket.close(sdk, 1006, 'detached')
        handleWebSocket.open(sdk)
        expect(f.start).toHaveBeenCalledTimes(1)
        expect(send.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([{
          type: 'user', uuid: expect.any(String), parent_tool_use_id: null, session_id: '',
          message: { role: 'user', content: [{ type: 'text', text: content }] },
          ...(source !== 'ordinary' && { planExecution: source === 'automatic' }),
        }])
      } finally {
        f.dispose()
      }
    },
  )

  it.each(['dropped interrupt', 'ordinary success', 'replayed text', 'child result', 'timeout'] as const)(
    'does not auto-continue an approved plan after %s', async outcome => {
      const f = openPlanApproval()
      let expire: (() => void) | undefined
      mockTimeout((callback, delay) => {
        if (delay === 10_000) expire = callback
        return 1
      })
      f.sdkSend.mockImplementation(raw =>
        outcome === 'dropped interrupt' && JSON.parse(String(raw)).request?.subtype === 'interrupt' ? 0 : 1)
      try {
        handleWebSocket.message(f.client, JSON.stringify(f.decision))
        await flushMicrotasks(50)
        expect(f.sdkSend).toHaveBeenCalledTimes(2)
        const [sentinel, result] = interruptedPlanFrames()
        if (outcome === 'dropped interrupt') emitPlanInterruption(f.sdk)
        if (outcome === 'ordinary success') {
          handleWebSocket.message(f.sdk, JSON.stringify({ ...result, stop_reason: 'end_turn', result: 'Already complete' }))
        }
        if (outcome === 'replayed text') {
          handleWebSocket.message(f.sdk, JSON.stringify({ ...sentinel, isReplay: true }))
          handleWebSocket.message(f.sdk, JSON.stringify(result))
        }
        if (outcome === 'child result') {
          for (const frame of interruptedPlanFrames()) {
            handleWebSocket.message(f.sdk, JSON.stringify({ ...frame, parent_tool_use_id: 'child' }))
          }
        }
        expire?.()
        await migrationMaintenance.drain()
        handleWebSocket.message(f.client, JSON.stringify(f.decision))
        await flushMicrotasks(40)
        expect(f.frames().filter(frame => frame.type === 'permission_resolved')).toHaveLength(1)
        expect(f.sdkSend).toHaveBeenCalledTimes(2)
        expect(f.start).not.toHaveBeenCalled()
        expect(f.send).not.toHaveBeenCalled()
        expect(f.metadata).toHaveBeenCalledWith(f.sessionId, expect.objectContaining({
          permissionMode: 'acceptEdits', runtimeModelId: 'claude-sonnet-5',
        }))
      } finally {
        f.dispose()
      }
    },
  )

  it.each(['restart', 'explicit Stop'] as const)(
    'keeps approved workers alive through a lead model interrupt until %s', async phase => {
      const f = openPlanApproval()
      const workerId = crypto.randomUUID()
      const kill = mock(() => {})
      const paused = mock(() => false)
      const removeListener = conversationService.addTeamRuntimeListener({ leadInterrupted: paused })
      f.sessions.set(workerId, {
        teamWorker: { parentSessionId: f.sessionId, memberId: 'reader', planId: 'test-plan' },
        pendingPermissionRequests: new Map(), pendingControlRequests: new Map(),
        proc: { kill, exited: Promise.resolve(0) }, outputDrain: Promise.resolve(),
      })
      try {
        handleWebSocket.message(f.client, JSON.stringify(f.decision))
        await flushMicrotasks(50)
        expect(f.sdkSend).toHaveBeenCalledTimes(2)
        expect(JSON.parse(String(f.sdkSend.mock.calls[1]![0])).request.subtype).toBe('interrupt')
        expect(paused).not.toHaveBeenCalled()
        expect(kill).not.toHaveBeenCalled()
        if (phase === 'explicit Stop') handleWebSocket.message(f.client, JSON.stringify({ type: 'stop_generation' }))
        emitPlanInterruption(f.sdk)
        await migrationMaintenance.drain()
        await conversationService.waitForTeamWorkersStopped(f.sessionId)
        expect(paused).toHaveBeenCalledTimes(phase === 'restart' ? 0 : 1)
        expect(kill).toHaveBeenCalledTimes(phase === 'restart' ? 0 : 1)
        expect(conversationService.hasSession(workerId)).toBe(phase === 'restart')
        expect(f.start).toHaveBeenCalledTimes(phase === 'restart' ? 1 : 0)
        expect(f.send).toHaveBeenCalledTimes(phase === 'restart' ? 1 : 0)
      } finally {
        removeListener()
        f.sessions.delete(workerId)
        f.dispose()
      }
    },
  )

  it.each(['before approval', 'after approval'] as const)(
    'does not switch a plan to the default provider when its selection disappears %s', async phase => {
      mockSavedDeepSeekProvider()
      const f = openPlanApproval()
      f.launch.runtimeProviderId = 'planning-provider'
      const remove = () => spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({
        activeId: null, providers: [], providerOrder: [],
      })
      try {
        if (phase === 'before approval') remove()
        handleWebSocket.message(f.client, JSON.stringify({
          ...f.decision, runtimeOverride: { providerId: 'deepseek', modelId: 'deepseek-v4-flash' },
        }))
        for (let i = 0; i < 100 && !f.sdkSend.mock.calls.length && !f.frames().some(frame => frame.type === 'error'); i++) {
          await Bun.sleep(5)
        }
        if (phase === 'after approval') {
          expect(f.sdkSend).toHaveBeenCalledTimes(2)
          remove()
          emitPlanInterruption(f.sdk)
          await migrationMaintenance.drain()
          expect(f.frames()).toContainEqual(expect.objectContaining({ code: 'CLI_RESTART_FAILED' }))
        } else {
          expect(f.sdkSend).not.toHaveBeenCalled()
          expect(f.frames()).toContainEqual(expect.objectContaining({ approvalOutcome: 'rejected' }))
          expect(f.metadata).not.toHaveBeenCalled()
        }
        expect(f.start).not.toHaveBeenCalled()
        expect(f.send).not.toHaveBeenCalled()
      } finally {
        f.dispose()
      }
    },
  )

  it.each([
    'offline', 'dropped', 'Stop before write', 'Stop after write', 'exit before write', 'incomplete receipt',
  ] as const)(
    'handles an ExitPlanMode model control at %s without replay', async phase => {
      mockSavedDeepSeekProvider()
      const f = openPlanApproval()
      const stop = () => handleWebSocket.message(f.client, JSON.stringify({ type: 'stop_generation' }))
      const setModel = conversationService.setModel.bind(conversationService)
      const model = spyOn(conversationService, 'setModel').mockImplementation((...args) => {
        const result = setModel(...args)
        if (phase === 'Stop before write') stop()
        if (phase === 'exit before write') f.lead.proc.exitCode = 1
        return result
      })
      if (phase === 'offline') handleWebSocket.close(f.sdk, 1006, 'detached')
      const written: string[] = []
      f.sdkSend.mockImplementation(raw => {
        const frame = JSON.parse(String(raw))
        const kind = frame.request?.subtype ?? frame.response?.response?.behavior
        if (kind === 'set_model' && phase === 'dropped') return 0
        written.push(kind)
        if (kind === 'set_model' && phase === 'Stop after write') stop()
        if (kind === 'set_model' && phase === 'incomplete receipt') {
          queueMicrotask(() => handleWebSocket.message(f.sdk, JSON.stringify({
            type: 'control_response', response: { request_id: frame.request_id },
          })))
        }
        return 1
      })
      try {
        handleWebSocket.message(f.client, JSON.stringify({
          ...f.decision, runtimeOverride: { providerId: 'deepseek', modelId: 'deepseek-v4-flash' },
        }))
        await flushMicrotasks(60)
        if (phase === 'offline') handleWebSocket.open(f.sdk)
        handleWebSocket.message(f.client, JSON.stringify({ type: 'sync_state' }))
        const snapshot = f.frames().filter(frame => frame.type === 'permission_request').at(-1)
        const uncertain = phase === 'Stop after write' || phase === 'incomplete receipt'
        expect(Boolean(snapshot?.submitting)).toBe(uncertain)
        expect(f.frames()).toContainEqual(expect.objectContaining({
          requestId: f.requestId, approvalOutcome: uncertain ? 'uncertain' : 'rejected',
        }))
        handleWebSocket.message(f.client, JSON.stringify({
          type: 'permission_response', requestId: f.requestId, allowed: false,
        }))
        expect(model).toHaveBeenCalledTimes(1)
        if (phase === 'exit before write') expect(written).toEqual([])
        else expect(written.filter(kind => kind !== 'interrupt')).toEqual(uncertain ? ['set_model'] : ['deny'])
        expect(f.metadata).not.toHaveBeenCalled()
      } finally {
        f.dispose()
      }
    },
  )

  it('approval instance keeps the replacement plan locked while the older model switch finishes', async () => {
    mockSavedDeepSeekProvider()
    const f = openPlanApproval()
    const earlier = deferred<boolean>()
    const current = deferred<boolean>()
    const setModel = spyOn(conversationService, 'setModel')
      .mockReturnValueOnce(earlier.promise).mockReturnValueOnce(current.promise)
    const respond = spyOn(conversationService, 'respondToPermission')
    const decision = { ...f.decision, runtimeOverride: { providerId: 'deepseek', modelId: 'deepseek-v4-flash' } }
    const latest = () => f.frames().findLast(frame => frame.type === 'permission_request')
    try {
      const original = latest().requestInstanceId
      handleWebSocket.message(f.client, JSON.stringify(decision))
      await flushMicrotasks(30)
      expect(setModel).toHaveBeenCalledTimes(1)
      handleWebSocket.message(f.sdk, JSON.stringify({
        type: 'control_request', request_id: f.requestId,
        request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: { plan: 'Replacement' } },
      }))
      const replacement = latest().requestInstanceId
      expect(replacement).toBeString()
      expect(replacement).not.toBe(original)
      expect(latest().submitting).toBeUndefined()
      handleWebSocket.message(f.client, JSON.stringify({ type: 'sync_state' }))
      expect(latest().submitting).toBeUndefined()
      handleWebSocket.message(f.client, JSON.stringify({ ...decision, requestInstanceId: replacement }))
      earlier.resolve(true)
      await flushMicrotasks(40)
      expect(setModel).toHaveBeenCalledTimes(2)
      expect(f.metadata).not.toHaveBeenCalled()
      handleWebSocket.message(f.client, JSON.stringify({ type: 'sync_state' }))
      expect(latest()).toMatchObject({ requestInstanceId: replacement, submitting: true })
      handleWebSocket.message(f.client, JSON.stringify({
        type: 'permission_response', requestId: f.requestId, requestInstanceId: replacement, allowed: false,
      }))
      expect(respond).not.toHaveBeenCalled()
      current.resolve(true)
      await migrationMaintenance.drain()
      expect(respond.mock.calls.map(call => [call[2], call[9]])).toEqual([[true, replacement]])
      expect(f.sdkSend).toHaveBeenCalledTimes(1)
      expect(f.frames().filter(frame => frame.type === 'permission_resolved')).toEqual([expect.objectContaining({
        requestId: f.requestId, requestInstanceId: replacement, allowed: true,
      })])
    } finally {
      earlier.resolve(false)
      current.resolve(false)
      await migrationMaintenance.drain()
      f.dispose()
    }
  })

  it('approval instance checks the legacy plan input before applying a queued decision', async () => {
    const sessionId = crypto.randomUUID()
    const ws = makeClientSocket(sessionId)
    const pending = { requestId: 'reused', toolName: 'ExitPlanMode', input: { plan: 'first' } }
    spyOn(conversationService, 'getPendingPermissionToolName').mockReturnValue('ExitPlanMode')
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([pending])
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({
      filePath: '/tmp/plan-session.jsonl', projectDir: '/tmp', workDir: '/tmp',
      transcriptMessageCount: 0, customTitle: null, runtimeProviderId: null, runtimeModelId: 'claude-sonnet-5',
    })
    const respond = spyOn(conversationService, 'respondToPermission').mockReturnValue(true)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'permission_response', requestId: 'reused', allowed: true,
      runtimeOverride: { providerId: null, modelId: 'claude-sonnet-5' },
    }))
    pending.input = { plan: 'replacement' }
    await migrationMaintenance.drain()
    expect(respond).not.toHaveBeenCalled()
    handleWebSocket.message(ws, JSON.stringify({ type: 'permission_response', requestId: 'reused', allowed: false }))
    expect(respond.mock.calls.map(call => call[2])).toEqual([false])
  })

  it.each(['receipt', 'interrupt'])('approval instance stops a plan handoff on reentrant replacement during %s', async phase => {
    const f = openPlanApproval()
    const instance = f.frames().find(frame => frame.type === 'permission_request')?.requestInstanceId
    const replace = () => f.sessions.set(f.sessionId, {
      ...f.lead, permissionResponseRequestIds: new Set(),
      pendingPermissionRequests: new Map([[f.requestId, { requestInstanceId: 'replacement', toolName: 'Read', input: {} }]]),
    })
    const interrupt = spyOn(conversationService, 'sendInterrupt').mockImplementation(() => {
      if (phase === 'interrupt') replace()
      return false
    })
    const receipts: string[] = []
    const unsubscribe = observeSessionTurns(event => {
      if (event.sessionId !== f.sessionId || event.type !== 'output' || event.message.type !== 'control_response') return
      receipts.push(event.message.request_instance_id)
      if (phase === 'receipt') replace()
    })
    try {
      handleWebSocket.message(f.client, JSON.stringify(f.decision))
      await migrationMaintenance.drain()
      expect(instance).toBeString()
      expect(receipts).toEqual([instance])
      expect(f.sdkSend).toHaveBeenCalledTimes(1)
      const resolutions = f.frames().filter(frame => frame.type === 'permission_resolved')
      expect(resolutions.map(frame => frame.requestInstanceId)).toEqual(phase === 'receipt' ? [] : [instance])
      expect(interrupt).toHaveBeenCalledTimes(phase === 'receipt' ? 0 : 1)
      expect(f.metadata).not.toHaveBeenCalled()
      expect(f.start).not.toHaveBeenCalled()
      expect(conversationService.getPendingPermissionToolName(f.sessionId, f.requestId, 'replacement')).toBe('Read')
    } finally {
      unsubscribe()
      f.dispose()
    }
  })

  it('keeps an offline ExitPlanMode decision pending for an explicit retry', async () => {
    const f = openPlanApproval()
    try {
      handleWebSocket.close(f.sdk, 1006, 'detached')
      handleWebSocket.message(f.client, JSON.stringify(f.decision))
      await flushMicrotasks(40)
      expect(f.frames()).toContainEqual(expect.objectContaining({
        code: 'PERMISSION_RESPONSE_DROPPED', approvalOutcome: 'rejected', requestId: f.requestId,
      }))
      expect(f.frames().some(frame => frame.type === 'permission_resolved')).toBe(false)
      expect(f.metadata).not.toHaveBeenCalled()
      expect(f.start).not.toHaveBeenCalled()
      handleWebSocket.open(f.sdk)
      expect(f.sdkSend).not.toHaveBeenCalled()
      handleWebSocket.message(f.client, JSON.stringify({
        type: 'permission_response', requestId: f.requestId, allowed: false,
      }))
      expect(f.sdkSend).toHaveBeenCalledTimes(1)
      expect(JSON.parse(String(f.sdkSend.mock.calls[0]![0])).response.response.behavior).toBe('deny')
    } finally {
      f.dispose()
    }
  })

  it.each([
    'first attempt', 'retry after refusal', 'deferred selection', 'explicit Stop', 'new input', 'close', 'clear', 'migration',
    'synchronous result', 'close during startup', 'Stop during startup', 'queued input after restart failure',
    'input during validation',
  ])('handles cross-provider ExitPlanMode approval on %s', async attempt => {
    const sessionId = `plan-cross-provider-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)

    let sessionRunning = true
    let pending = true
    spyOn(conversationService, 'hasSession').mockImplementation(() => sessionRunning)
    spyOn(conversationService, 'getPendingPermissionToolName').mockImplementation(() => pending ? 'ExitPlanMode' : undefined)
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue('/tmp')
    const respond = spyOn(conversationService, 'respondToPermission').mockImplementation(() => {
      pending = false
      return true
    })
    const interrupt = spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)
    spyOn(conversationService, 'stopSession').mockImplementation(() => {
      sessionRunning = false
    })
    spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    const starting = deferred()
    const releaseStartup = deferred()
    let startupSignal: AbortSignal | undefined
    spyOn(conversationService, 'startSession').mockImplementation(async (_id, _cwd, _url, options) => {
      if (attempt.endsWith('during startup')) {
        startupSignal = options?.startupSignal
        starting.resolve()
        await releaseStartup.promise
      }
      if (attempt === 'queued input after restart failure') throw new Error('fixture launch failed')
      sessionRunning = true
    })
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({
      filePath: '/tmp/plan-session.jsonl',
      projectDir: '/tmp',
      workDir: '/tmp',
      transcriptMessageCount: 0,
      customTitle: null,
      runtimeProviderId: 'deepseek',
      runtimeModelId: 'deepseek-v4-pro',
    })
    spyOn(sessionService, 'appendSessionMetadata').mockResolvedValue(undefined)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    spyOn(sessionService, 'shouldPersistSession').mockReturnValue(false)
    const consoleError = spyOn(console, 'error').mockImplementation(() => {})

    const outputCallbacks = new Set<(msg: any) => void>()
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.add(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_sid, callback) => {
      outputCallbacks.delete(callback)
    })
    const emitInterruptedResult = () => {
      for (const frame of interruptedPlanFrames()) {
        for (const callback of [...outputCallbacks]) callback(frame)
      }
    }
    if (attempt === 'synchronous result') interrupt.mockImplementation(() => {
      emitInterruptedResult()
      return true
    })

    handleWebSocket.open(ws)
    handleWebSocket.open(second)
    // The approval bar sits on an active turn: the CLI is blocked waiting for
    // this permission, so stop_generation must interrupt it before restart.
    __markActiveTurnForTests(sessionId)
    const permissionUpdates = attempt === 'first attempt'
      ? undefined
      : [{ type: 'setMode', destination: 'session', mode: 'acceptEdits' }]
    const decision = JSON.stringify({
      type: 'permission_response',
      requestId: 'perm-plan-2',
      allowed: true,
      permissionUpdates,
      runtimeOverride: {
        providerId: null,
        modelId: 'claude-sonnet-5',
      },
    })
    if (attempt === 'deferred selection') {
      handleWebSocket.message(ws, JSON.stringify({
        type: 'set_runtime_config', providerId: null, modelId: 'claude-sonnet-5',
      }))
      await flushMicrotasks(30)
      expect(sessionService.appendSessionMetadata).toHaveBeenCalledWith(sessionId, expect.objectContaining({
        runtimeProviderId: null, runtimeModelId: 'claude-sonnet-5',
      }))
      expect(conversationService.startSession).not.toHaveBeenCalled()
    }
    if (attempt === 'retry after refusal') {
      respond.mockReturnValueOnce(false)
      handleWebSocket.message(ws, decision)
      await flushMicrotasks(30)
      expect(ws.sent.map(payload => JSON.parse(payload))).toContainEqual(expect.objectContaining({
        type: 'error', code: 'PERMISSION_RESPONSE_DROPPED', approvalOutcome: 'rejected',
      }))
      expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
      expect(conversationService.sendInterrupt).not.toHaveBeenCalled()
      expect(conversationService.stopSession).not.toHaveBeenCalled()
      expect(respond).toHaveBeenCalledTimes(1)
      respond.mockClear()
      ws.sent.length = 0
    }
    const validation = deferred()
    const validating = deferred()
    if (attempt === 'input during validation') {
      const launchInfo = await sessionService.getSessionLaunchInfo(sessionId)
      spyOn(sessionService, 'getSessionLaunchInfo').mockImplementationOnce(async () => {
        validating.resolve()
        await validation.promise
        return launchInfo
      })
    }
    handleWebSocket.message(ws, decision)
    handleWebSocket.message(second, decision)
    handleWebSocket.message(second, JSON.stringify({ type: 'permission_response', requestId: 'perm-plan-2', allowed: false }))
    if (attempt === 'input during validation') {
      await validating.promise
      handleWebSocket.message(second, JSON.stringify({ type: 'user_message', content: 'Review only.' }))
      await flushMicrotasks(30)
      expect(conversationService.sendMessage).not.toHaveBeenCalled()
      validation.resolve()
    }
    await flushMicrotasks(30)

    expect(consoleError).not.toHaveBeenCalled()

    const errorMessage = ws.sent
      .map((payload) => JSON.parse(payload))
      .find((msg) => msg.type === 'error')
    expect(errorMessage).toBeUndefined()

    expect(conversationService.respondToPermission).toHaveBeenCalledWith(
      sessionId,
      'perm-plan-2',
      true,
      undefined,
      undefined,
      undefined,
      permissionUpdates,
    )
    expect(conversationService.sendInterrupt).toHaveBeenCalledWith(sessionId, 'lead-only')

    if (attempt === 'explicit Stop') handleWebSocket.message(second, JSON.stringify({ type: 'stop_generation' }))
    if (attempt === 'new input' || attempt === 'queued input after restart failure') {
      handleWebSocket.message(second, JSON.stringify({
        type: 'user_message', content: 'Review only.',
        ...(attempt === 'queued input after restart failure' && { clientMessageId: 'follow-up' }),
      }))
    }
    if (attempt === 'close') closeSessionConnection(sessionId)
    if (attempt === 'clear') {
      spyOn(sessionService, 'clearSessionTranscript').mockResolvedValue()
      handleWebSocket.message(second, JSON.stringify({ type: 'user_message', content: '/clear' }))
    }
    if (attempt === 'migration') {
      migrationMaintenance.begin()
      const drained = mock(() => {})
      void migrationMaintenance.drain().then(drained)
      await flushMicrotasks(20)
      expect(drained).not.toHaveBeenCalled()
    }
    await flushMicrotasks(20)
    // The CLI writes the interrupted result, then the restart runs.
    if (attempt !== 'synchronous result') emitInterruptedResult()
    if (attempt.endsWith('during startup')) {
      await starting.promise
      if (attempt === 'close during startup') closeSessionConnection(sessionId)
      else handleWebSocket.message(second, JSON.stringify({ type: 'stop_generation' }))
      releaseStartup.resolve()
      await flushMicrotasks(50)
      expect(startupSignal?.aborted).toBe(true)
      expect(respond).toHaveBeenCalledTimes(1)
      expect(conversationService.sendMessage).not.toHaveBeenCalled()
      return
    }
    await flushMicrotasks(30)
    await new Promise((resolve) => setTimeout(resolve, 100))
    await flushMicrotasks(30)

    if (attempt === 'queued input after restart failure') {
      expect(respond).toHaveBeenCalledTimes(1)
      expect(conversationService.startSession).toHaveBeenCalledTimes(1)
      expect(conversationService.sendMessage).not.toHaveBeenCalled()
      expect(second.sent.map(payload => JSON.parse(payload))).toContainEqual(expect.objectContaining({
        code: 'USER_TURN_FAILED', retryable: true, clientMessageId: 'follow-up',
      }))
      return
    }
    if (['explicit Stop', 'close', 'clear', 'migration'].includes(attempt)) {
      expect(conversationService.respondToPermission).toHaveBeenCalledTimes(1)
      expect(conversationService.startSession).not.toHaveBeenCalled()
      expect(conversationService.sendMessage).not.toHaveBeenCalled()
      if (attempt === 'clear') expect(sessionService.clearSessionTranscript).toHaveBeenCalledTimes(1)
      if (attempt === 'close') expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
      if (attempt === 'migration') await migrationMaintenance.drain()
      if (attempt === 'explicit Stop') {
        handleWebSocket.message(second, JSON.stringify({ type: 'user_message', content: 'Review only.' }))
        await flushMicrotasks(100)
        await new Promise(resolve => setTimeout(resolve, 75))
        expect(conversationService.startSession).toHaveBeenCalledWith(sessionId, '/tmp', expect.any(String),
          expect.objectContaining({ providerId: null, model: 'claude-sonnet-5' }))
        expect(conversationService.sendMessage).toHaveBeenCalledTimes(1)
        expect(conversationService.sendMessage).toHaveBeenCalledWith(sessionId, 'Review only.', undefined, expect.any(Object))
      }
      return
    }
    handleWebSocket.message(second, decision)
    await flushMicrotasks(30)
    expect(conversationService.respondToPermission).toHaveBeenCalledTimes(1)
    expect(conversationService.sendInterrupt).toHaveBeenCalledTimes(1)
    expect(conversationService.stopSession).toHaveBeenCalledTimes(1)
    expect(conversationService.startSession).toHaveBeenCalledTimes(1)
    expect(conversationService.sendMessage).toHaveBeenCalledTimes(1)
    if (permissionUpdates) {
      expect(sessionService.appendSessionMetadata).toHaveBeenCalledWith(sessionId, expect.objectContaining({ permissionMode: 'acceptEdits' }))
    }
    // A runtime restart replaces only the lead's process; approved team
    // members are independent processes and keep working.
    expect(conversationService.stopSession).toHaveBeenCalledWith(sessionId, { keepTeamWorkers: true })
    expect(conversationService.startSession).toHaveBeenCalledWith(
      sessionId,
      '/tmp',
      expect.stringContaining(`/sdk/${sessionId}`),
      expect.objectContaining({
        providerId: null,
        model: 'claude-sonnet-5',
      }),
    )
    expect(conversationService.sendMessage).toHaveBeenCalledWith(
      sessionId,
      attempt === 'new input' || attempt === 'input during validation'
        ? 'Review only.' : 'The plan is approved. Continue with the implementation.',
      undefined,
      expect.objectContaining({ canSend: expect.any(Function) }),
    )
  })

  it('keeps the permission pending when the in-process model switch fails', async () => {
    mockSavedDeepSeekProvider()
    const sessionId = `plan-set-model-fail-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)

    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionToolName').mockReturnValue('ExitPlanMode')
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue('/tmp')
    spyOn(conversationService, 'setModel').mockRejectedValue(new Error('model unavailable'))
    spyOn(conversationService, 'respondToPermission').mockReturnValue(true)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({
      filePath: '/tmp/plan-session.jsonl',
      projectDir: '/tmp',
      workDir: '/tmp',
      transcriptMessageCount: 0,
      customTitle: null,
      runtimeProviderId: 'deepseek',
      runtimeModelId: 'deepseek-v4-pro',
    })
    spyOn(sessionService, 'appendSessionMetadata').mockResolvedValue(undefined)

    handleWebSocket.open(ws)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'permission_response',
      requestId: 'perm-plan-3',
      allowed: true,
      runtimeOverride: {
        providerId: 'deepseek',
        modelId: 'deepseek-v4-flash',
      },
    }))
    await flushMicrotasks(30)

    expect(conversationService.setModel).toHaveBeenCalledWith(sessionId, 'deepseek-v4-flash', undefined, expect.any(AbortSignal))
    expect(conversationService.respondToPermission).not.toHaveBeenCalled()
    expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'error',
      message: 'Failed to complete the execution model transition. Synchronize the session before continuing.',
      code: 'RUNTIME_CONFIG_INVALID',
      requestId: 'perm-plan-3',
      permissionType: 'tool',
      approvalOutcome: 'uncertain',
    })

    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([{
      requestId: 'perm-plan-3', toolName: 'ExitPlanMode', input: {}, autoAnswerDeadline: null,
    }])
    ws.sent.length = 0
    handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
    expect(ws.sent.map(payload => JSON.parse(payload))).toContainEqual(expect.objectContaining({
      type: 'permission_request', requestId: 'perm-plan-3', autoAnswerDeadline: null, submitting: true,
    }))
    expect(ws.sent.map(payload => JSON.parse(payload))).toContainEqual(expect.objectContaining({
      type: 'permission_requests_snapshot', toolRequestIds: ['perm-plan-3'], computerUseRequestIds: [],
    }))
  })

  it.each(['model', 'metadata', 'unavailable'] as const)('keeps a failed %s side effect uncertain without replaying the transition', async (failure) => {
    mockSavedDeepSeekProvider()
    const sessionId = `plan-uncertain-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue('/tmp')
    spyOn(conversationService, 'getPendingPermissionToolName').mockReturnValue('ExitPlanMode')
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({
      filePath: '/tmp/plan-session.jsonl', projectDir: '/tmp', workDir: '/tmp',
      transcriptMessageCount: 0, customTitle: null,
      runtimeProviderId: 'deepseek', runtimeModelId: 'deepseek-v4-pro',
    })
    const setModel = spyOn(conversationService, 'setModel').mockImplementation(async () => {
      if (failure === 'model') throw new Error('model command sent but acknowledgement lost')
      return failure !== 'unavailable'
    })
    const metadata = spyOn(sessionService, 'appendSessionMetadata').mockImplementation(async () => {
      throw new Error('metadata may have been persisted before failure')
    })
    const respond = spyOn(conversationService, 'respondToPermission').mockReturnValue(true)
    const decision = JSON.stringify({
      type: 'permission_response', requestId: 'uncertain-plan', allowed: true,
      runtimeOverride: { providerId: 'deepseek', modelId: 'deepseek-v4-flash' },
    })
    handleWebSocket.message(first, decision)
    handleWebSocket.message(second, decision)
    await flushMicrotasks(40)
    expect(first.sent.map(payload => JSON.parse(payload))).toContainEqual(expect.objectContaining({
      type: 'error', requestId: 'uncertain-plan', permissionType: 'tool', approvalOutcome: 'uncertain',
    }))
    handleWebSocket.message(second, decision)
    await flushMicrotasks(40)
    expect(setModel).toHaveBeenCalledTimes(1)
    expect(metadata).toHaveBeenCalledTimes(failure === 'metadata' ? 1 : 0)
    expect(respond).not.toHaveBeenCalled()
  })

  it.each(['finalize', 'stop'] as const)('does not repeat plan approval after an uncertain %s boundary', async (failure) => {
    const sessionId = `plan-boundary-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getSessionWorkDir').mockReturnValue('/tmp')
    spyOn(conversationService, 'getPendingPermissionToolName').mockReturnValue('ExitPlanMode')
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({
      filePath: '/tmp/plan-session.jsonl', projectDir: '/tmp', workDir: '/tmp',
      transcriptMessageCount: 0, customTitle: null,
      runtimeProviderId: 'deepseek', runtimeModelId: 'deepseek-v4-pro',
    })
    const metadata = spyOn(sessionService, 'appendSessionMetadata').mockResolvedValue(undefined)
    const respond = spyOn(conversationService, 'respondToPermission').mockImplementation(() => {
      if (failure === 'finalize') throw new Error('approval send outcome lost')
      return true
    })
    const interrupt = spyOn(conversationService, 'sendInterrupt').mockImplementation(() => {
      throw new Error('interrupt acknowledgement lost')
    })
    const start = spyOn(conversationService, 'startSession')
    const decision = JSON.stringify({
      type: 'permission_response', requestId: 'boundary-plan', allowed: true,
      runtimeOverride: { providerId: null, modelId: 'claude-sonnet-5' },
    })
    handleWebSocket.message(ws, decision)
    await flushMicrotasks(40)
    expect(ws.sent.map(payload => JSON.parse(payload))).toContainEqual(expect.objectContaining({
      type: 'error', requestId: 'boundary-plan', permissionType: 'tool', approvalOutcome: 'uncertain',
    }))
    handleWebSocket.message(ws, decision)
    handleWebSocket.message(ws, JSON.stringify({ type: 'permission_response', requestId: 'boundary-plan', allowed: false }))
    await flushMicrotasks(40)
    expect(metadata).toHaveBeenCalledTimes(1)
    expect(respond).toHaveBeenCalledTimes(1)
    expect(interrupt).toHaveBeenCalledTimes(failure === 'stop' ? 1 : 0)
    expect(start).not.toHaveBeenCalled()
  })

  it('releases a dropped plan response for a fresh decision from another client', async () => {
    const sessionId = crypto.randomUUID()
    const requestId = 'dropped-plan'
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    spyOn(conversationService, 'getPendingPermissionToolName').mockReturnValue('ExitPlanMode')
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([{
      requestId, toolName: 'ExitPlanMode', input: {},
    }])
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({
      filePath: '/tmp/plan-session.jsonl', projectDir: '/tmp', workDir: '/tmp',
      transcriptMessageCount: 0, customTitle: null,
      runtimeProviderId: null, runtimeModelId: 'claude-sonnet-5',
    })
    const respond = spyOn(conversationService, 'respondToPermission').mockReturnValueOnce(false).mockReturnValue(true)
    handleWebSocket.open(first)
    handleWebSocket.message(first, JSON.stringify({
      type: 'permission_response', requestId, allowed: true,
      runtimeOverride: { providerId: null, modelId: 'claude-sonnet-5' },
    }))
    handleWebSocket.open(second)
    const deny = JSON.stringify({ type: 'permission_response', requestId, allowed: false })
    handleWebSocket.message(second, deny)
    expect(respond).not.toHaveBeenCalled()
    await flushMicrotasks(30)
    for (const ws of [first, second]) {
      expect(ws.sent.map(raw => JSON.parse(raw))).toContainEqual(expect.objectContaining({
        type: 'error', code: 'PERMISSION_RESPONSE_DROPPED', requestId, approvalOutcome: 'rejected',
      }))
    }
    handleWebSocket.message(second, JSON.stringify({ type: 'sync_state' }))
    const replay = second.sent.map(raw => JSON.parse(raw)).filter(frame => frame.type === 'permission_request')
    expect(replay.map(frame => frame.submitting)).toEqual([true, undefined])
    handleWebSocket.message(second, deny)
    expect(respond.mock.calls.map(call => call[2])).toEqual([true, false])
  })

  it('correlates a dropped SDK answer to the submitting attempt across clients', async () => {
    const sessionId = crypto.randomUUID()
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    spyOn(conversationService, 'getPendingPermissionToolName').mockReturnValue('Read')
    const respond = spyOn(conversationService, 'respondToPermission').mockReturnValue(false)
    handleWebSocket.open(first)
    handleWebSocket.open(second)
    const decision = { type: 'permission_response', requestId: 'request', allowed: false, inputAttemptId: 'submission-1' }
    handleWebSocket.message(first, JSON.stringify(decision))
    await migrationMaintenance.drain()
    expect(respond).toHaveBeenCalledTimes(1)
    for (const ws of [first, second]) expect(JSON.parse(ws.sent.at(-1)!)).toMatchObject({
      type: 'error', requestId: 'request', code: 'PERMISSION_RESPONSE_DROPPED',
      approvalOutcome: 'rejected', inputAttemptId: 'submission-1',
    })
    handleWebSocket.message(first, JSON.stringify({ ...decision, inputAttemptId: 'bad id' }))
    expect(JSON.parse(first.sent.at(-1)!)).not.toHaveProperty('inputAttemptId')
  })

  it('rejects both numbered decisions coalesced behind a refused plan without a second SDK response', async () => {
    const sessionId = crypto.randomUUID()
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
    spyOn(conversationService, 'getPendingPermissionToolName').mockReturnValue('ExitPlanMode')
    const respond = spyOn(conversationService, 'respondToPermission')
    handleWebSocket.open(first)
    handleWebSocket.open(second)
    const message = { type: 'permission_response', requestId: 'invalid', allowed: true, runtimeOverride: { providerId: null, modelId: ' ' } }
    for (const [ws, inputAttemptId] of [[first, 'one'], [second, 'two']] as const) {
      handleWebSocket.message(ws, JSON.stringify({ ...message, inputAttemptId }))
    }
    await migrationMaintenance.drain()
    expect(respond).not.toHaveBeenCalled()
    for (const [ws, inputAttemptId] of [[first, 'one'], [second, 'two']] as const) {
      expect(ws.sent.map(raw => JSON.parse(raw))).toContainEqual(expect.objectContaining({
        type: 'error', requestId: 'invalid', approvalOutcome: 'rejected', inputAttemptId,
      }))
    }
  })

  it('reconciles coalesced plan refusals across socket replacement without reusing the receipt for another request', async () => {
    const sessionId = crypto.randomUUID()
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    const resumed = makeClientSocket(sessionId)
    const pending = { requestId: 'same', toolName: 'ExitPlanMode', input: {} }
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
    spyOn(conversationService, 'getPendingPermissionToolName').mockReturnValue('ExitPlanMode')
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([pending])
    const respond = spyOn(conversationService, 'respondToPermission')
    handleWebSocket.open(first)
    handleWebSocket.open(second)
    const message = { type: 'permission_response', requestId: 'same', allowed: true, runtimeOverride: { providerId: null, modelId: ' ' } }
    handleWebSocket.message(first, JSON.stringify({ ...message, inputAttemptId: 'first' }))
    handleWebSocket.message(second, JSON.stringify({ ...message, inputAttemptId: 'second' }))
    handleWebSocket.close(second, 1006, 'reconnecting')
    handleWebSocket.open(resumed)
    await migrationMaintenance.drain()
    expect(respond).not.toHaveBeenCalled()
    expect(resumed.sent.map(raw => JSON.parse(raw))).toContainEqual(expect.objectContaining({
      type: 'error', requestId: 'same', approvalOutcome: 'rejected', rejectedInputAttemptIds: ['first', 'second'],
    }))
    const replay = () => {
      resumed.sent.length = 0
      handleWebSocket.message(resumed, JSON.stringify({ type: 'sync_state' }))
      return resumed.sent.map(raw => JSON.parse(raw)).find(frame => frame.type === 'permission_request')
    }
    expect(replay()).toMatchObject({ requestId: 'same', rejectedInputAttemptIds: ['first', 'second'] })
    handleWebSocket.message(first, JSON.stringify({ ...message, inputAttemptId: 'retry' }))
    const submitting = replay()
    expect(submitting.submitting).toBe(true)
    expect(submitting).not.toHaveProperty('rejectedInputAttemptIds')
    await migrationMaintenance.drain()
    expect(replay().rejectedInputAttemptIds).toEqual(['first', 'second', 'retry'])
    pending.input = {}
    expect(replay()).not.toHaveProperty('rejectedInputAttemptIds')
  })

  it('unlocks a disconnected IM approval through the bridge once and ignores late refusals on retry', async () => {
    class Peer extends EventEmitter {
      readyState = 1
      sent: string[] = []
      send(raw: string) { this.sent.push(raw) }
      close(code: number) {
        this.readyState = 3
        this.emit('close', code, 'fixture')
      }
      async receive(...frames: string[]) {
        for (const frame of frames) this.emit('message', frame)
        // The bridge delivers through a per-chat promise chain.
        await new Promise<void>(resolve => setImmediate(resolve))
      }
    }
    const sockets: { default: () => Peer } = await import(Bun.resolveSync('ws', import.meta.dir + '/../../../adapters/common'))
    const transport = spyOn(sockets, 'default')
    Object.assign(transport, { OPEN: 1, CLOSED: 3 })
    const f = openPlanApproval()
    const bridge = new WsBridge('fixture://offline', 'test', 'fixture-token')
    const pending = new Map<string, Set<string>>()
    const submittingPermissions = new Map<string, Set<string>>()
    const runtime = { state: 'idle' as const, pendingPermissionCount: 0 }
    const submit = () => submitImPermissionDecision(
      'chat', { requestId: f.requestId, allowed: false }, pending.get('chat'), submittingPermissions, bridge,
    )
    const connect = async () => {
      const peer = new Peer()
      transport.mockImplementationOnce(() => peer)
      const client = makeClientSocket(f.sessionId)
      bridge.connectSession('chat', f.sessionId)
      bridge.onServerMessage('chat', message => syncImPermissionState('chat', message, runtime, pending, {
        submittingPermissions, requestSyncState: id => bridge.requestSyncState(id),
      }))
      handleWebSocket.open(client)
      await peer.receive(...client.sent)
      return { peer, client }
    }
    try {
      const first = await connect()
      const instance = f.frames().find(frame => frame.type === 'permission_request').requestInstanceId
      expect(instance).toBeString()
      handleWebSocket.message(f.client, JSON.stringify({
        ...f.decision, inputAttemptId: 'desktop', runtimeOverride: { providerId: null, modelId: ' ' },
      }))
      expect(submit()).toBe('sent')
      const original = JSON.parse(first.peer.sent[0]!)
      expect(original).toMatchObject({ type: 'permission_response', requestId: f.requestId, requestInstanceId: instance })
      expect(original.inputAttemptId).toMatch(/^[\w-]{1,128}$/)
      handleWebSocket.message(first.client, first.peer.sent[0]!)
      handleWebSocket.close(first.client, 1006, 'lost receipt')
      first.peer.close(1006)
      await migrationMaintenance.drain()
      const refusal = f.client.sent.find(raw => JSON.parse(raw).type === 'error')!
      expect(JSON.parse(refusal)).toMatchObject({
        approvalOutcome: 'rejected', requestInstanceId: instance, rejectedInputAttemptIds: ['desktop', original.inputAttemptId],
      })
      expect(submit()).toBe('submitting')
      const { peer, client } = await connect()
      const replay = client.sent.find(raw => JSON.parse(raw).type === 'permission_request')!
      expect(JSON.parse(replay)).toMatchObject({
        requestInstanceId: instance, rejectedInputAttemptIds: ['desktop', original.inputAttemptId],
      })
      expect(peer.sent).toEqual([])
      expect(f.sdkSend).not.toHaveBeenCalled()
      expect(submit()).toBe('sent')
      const retry = JSON.parse(peer.sent[0]!)
      expect(retry.inputAttemptId).toBeString()
      expect(retry.inputAttemptId).not.toBe(original.inputAttemptId)
      expect(retry.requestInstanceId).toBe(instance)
      await peer.receive(refusal, replay)
      expect(submit()).toBe('submitting')
      expect(peer.sent).toHaveLength(1)
      client.sent.length = 0
      handleWebSocket.message(client, peer.sent[0]!)
      await peer.receive(...client.sent)
      expect(f.sdkSend).toHaveBeenCalledTimes(1)
      expect(submit()).toBe('not_pending')
      expect(submittingPermissions.size).toBe(0)
    } finally {
      bridge.destroy()
      transport.mockRestore()
      f.dispose()
    }
  })

  it('replays a direct plan refusal and never forwards the refused attempt after SDK reconnect', async () => {
    const f = openPlanApproval()
    try {
      const instance = f.frames().find(frame => frame.type === 'permission_request').requestInstanceId
      const answer = {
        type: 'permission_response', requestId: f.requestId, requestInstanceId: instance,
        allowed: true, inputAttemptId: 'dropped',
      }
      handleWebSocket.close(f.sdk, 1006, 'offline')
      handleWebSocket.message(f.client, JSON.stringify(answer))
      await migrationMaintenance.drain()
      const resumed = makeClientSocket(f.sessionId)
      handleWebSocket.open(resumed)
      expect(resumed.sent.map(raw => JSON.parse(raw))).toContainEqual(expect.objectContaining({
        type: 'permission_request', requestInstanceId: instance, rejectedInputAttemptIds: ['dropped'],
      }))
      handleWebSocket.open(f.sdk)
      handleWebSocket.message(resumed, JSON.stringify(answer))
      expect(f.sdkSend).not.toHaveBeenCalled()
      handleWebSocket.message(resumed, JSON.stringify({ ...answer, allowed: false, inputAttemptId: 'fresh' }))
      expect(f.sdkSend).toHaveBeenCalledTimes(1)
      expect(JSON.parse(String(f.sdkSend.mock.calls[0]![0])).response.response.behavior).toBe('deny')
    } finally {
      f.dispose()
    }
  })

  it('keeps a replacement plan actionable while an earlier instance is queued for a model switch', async () => {
    const sessionId = crypto.randomUUID()
    const ws = makeClientSocket(sessionId)
    const pending = { requestId: 'same', requestInstanceId: 'first', toolName: 'ExitPlanMode', input: {} }
    spyOn(conversationService, 'getPendingPermissionToolName').mockImplementation((_id, _requestId, instance) =>
      instance === undefined || instance === pending.requestInstanceId ? pending.toolName : undefined)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([pending])
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
    const respond = spyOn(conversationService, 'respondToPermission').mockReturnValue(false)
    const barrier = deferred()
    void __enqueueRuntimeTransitionForTests(sessionId, barrier.promise)
    handleWebSocket.open(ws)
    try {
      handleWebSocket.message(ws, JSON.stringify({
        type: 'permission_response', requestId: 'same', requestInstanceId: 'first', allowed: true,
        inputAttemptId: 'old', runtimeOverride: { providerId: null, modelId: ' ' },
      }))
      pending.requestInstanceId = 'replacement'
      pending.input = {}
      ws.sent.length = 0
      handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
      handleWebSocket.message(ws, JSON.stringify({
        type: 'permission_response', requestId: 'same', requestInstanceId: 'replacement',
        allowed: false, inputAttemptId: 'new',
      }))
    } finally {
      barrier.resolve()
      await __enqueueRuntimeTransitionForTests(sessionId, Promise.resolve())
    }
    const frames = ws.sent.map(raw => JSON.parse(raw))
    expect(respond.mock.calls.map(call => call[2])).toEqual([false])
    expect(frames.find(frame => frame.type === 'permission_request')?.submitting).toBeUndefined()
    expect(frames.filter(frame => frame.type === 'error')).toEqual([expect.objectContaining({
      code: 'PERMISSION_RESPONSE_DROPPED', requestInstanceId: 'replacement', inputAttemptId: 'new',
    })])
    pending.requestInstanceId = 'third'
    ws.sent.length = 0
    handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
    const third = ws.sent.map(raw => JSON.parse(raw)).find(frame => frame.type === 'permission_request')
    expect(third.requestInstanceId).toBe('third')
    expect(third).not.toHaveProperty('rejectedInputAttemptIds')
  })

  it('releases every submitting client after a definite plan approval rejection', async () => {
    const sessionId = `rejected-plan-clients-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    spyOn(conversationService, 'getPendingPermissionToolName').mockReturnValue('ExitPlanMode')
    handleWebSocket.open(first)
    handleWebSocket.open(second)
    const decision = JSON.stringify({
      type: 'permission_response', requestId: 'invalid-shared-plan', allowed: true,
      runtimeOverride: { providerId: null, modelId: ' ' },
    })
    handleWebSocket.message(first, decision)
    handleWebSocket.message(second, decision)
    await flushMicrotasks(30)
    for (const ws of [first, second]) {
      expect(ws.sent.map(payload => JSON.parse(payload))).toContainEqual(expect.objectContaining({
        type: 'error', requestId: 'invalid-shared-plan', permissionType: 'tool', approvalOutcome: 'rejected',
      }))
    }
  })

  it('rejects invalid plan input before any side effect and replays the original owner request on sync', async () => {
    const ws = makeClientSocket(`invalid-plan-${crypto.randomUUID()}`)
    spyOn(conversationService, 'getPendingPermissionToolName').mockReturnValue('ExitPlanMode')
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([{
      requestId: 'invalid-plan', toolName: 'ExitPlanMode', input: {}, autoAnswerDeadline: null,
    }])
    const setModel = spyOn(conversationService, 'setModel')
    const respond = spyOn(conversationService, 'respondToPermission')
    const metadata = spyOn(sessionService, 'appendSessionMetadata')
    handleWebSocket.message(ws, JSON.stringify({
      type: 'permission_response', requestId: 'invalid-plan', allowed: true,
      runtimeOverride: { providerId: null, modelId: ' ' },
    }))
    await flushMicrotasks(30)
    expect(ws.sent.map(payload => JSON.parse(payload))).toContainEqual(expect.objectContaining({
      type: 'error', requestId: 'invalid-plan', permissionType: 'tool', approvalOutcome: 'rejected',
    }))
    expect(setModel).not.toHaveBeenCalled()
    expect(respond).not.toHaveBeenCalled()
    expect(metadata).not.toHaveBeenCalled()
    ws.sent.length = 0
    handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
    expect(ws.sent.map(payload => JSON.parse(payload))).toContainEqual(expect.objectContaining({
      type: 'permission_request', requestId: 'invalid-plan', autoAnswerDeadline: null,
    }))
    expect(ws.sent.map(payload => JSON.parse(payload))).toContainEqual(expect.objectContaining({
      type: 'permission_requests_snapshot', toolRequestIds: ['invalid-plan'], computerUseRequestIds: [],
    }))
  })

  it.each(['owner-send', 'stop'] as const)('does not unlock a plan response after a failure at %s', async (failure) => {
    const sessionId = `plan-finalize-fault-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    let pending = true
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionToolName').mockImplementation(() => pending ? 'ExitPlanMode' : undefined)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({
      filePath: '/tmp/plan-session.jsonl', projectDir: '/tmp', workDir: '/tmp',
      transcriptMessageCount: 0, customTitle: null,
      runtimeProviderId: 'deepseek', runtimeModelId: 'deepseek-v4-pro',
    })
    spyOn(sessionService, 'appendSessionMetadata').mockResolvedValue()
    const respond = spyOn(conversationService, 'respondToPermission').mockImplementation(() => {
      pending = false
      if (failure === 'owner-send') throw new Error('owner send failed after removing pending')
      return true
    })
    const interrupt = spyOn(conversationService, 'sendInterrupt').mockImplementation(() => { throw new Error('interrupt failed') })
    const start = spyOn(conversationService, 'startSession').mockResolvedValue()
    handleWebSocket.open(first)
    handleWebSocket.open(second)
    __markActiveTurnForTests(sessionId)
    const decision = JSON.stringify({
      type: 'permission_response', requestId: 'finalize-plan', allowed: true,
      runtimeOverride: { providerId: null, modelId: 'claude-sonnet-5' },
    })
    handleWebSocket.message(first, decision)
    await flushMicrotasks(40)
    expect(first.sent.map(payload => JSON.parse(payload))).toContainEqual(expect.objectContaining({
      type: 'error', requestId: 'finalize-plan', permissionType: 'tool', approvalOutcome: 'uncertain',
    }))
    handleWebSocket.message(second, decision)
    await flushMicrotasks(40)
    expect(respond).toHaveBeenCalledTimes(1)
    expect(interrupt).toHaveBeenCalledTimes(failure === 'stop' ? 1 : 0)
    expect(start).not.toHaveBeenCalled()
    handleWebSocket.message(second, JSON.stringify({ type: 'sync_state' }))
    expect(second.sent.map(payload => JSON.parse(payload))).toContainEqual(expect.objectContaining({
      type: 'permission_requests_snapshot', toolRequestIds: [], computerUseRequestIds: [],
    }))
  })

  it('ignores late external approval responses before reaching the SDK owner', () => {
    const ws = makeClientSocket(`late-approval-${crypto.randomUUID()}`)
    spyOn(conversationService, 'getPendingPermissionToolName').mockReturnValue(undefined)
    const respond = spyOn(conversationService, 'respondToPermission').mockReturnValue(true)
    handleWebSocket.message(ws, JSON.stringify({ type: 'permission_response', requestId: 'already-resolved', allowed: true }))
    expect(respond).not.toHaveBeenCalled()
  })

  it('only forwards boundary resolutions while Stop gates late unscoped output', () => {
    const sessionId = `permission-stop-resolution-${crypto.randomUUID()}`
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    const outputCallbacks = new Set<(cliMsg: any) => void>()
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.add(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_sid, callback) => {
      outputCallbacks.delete(callback)
    })
    spyOn(conversationService, 'sendInterrupt').mockReturnValue(true)

    handleWebSocket.open(first)
    handleWebSocket.open(second)
    __markActiveTurnForTests(sessionId)
    handleWebSocket.message(first, JSON.stringify({ type: 'stop_generation' }))
    first.sent.length = 0
    second.sent.length = 0

    for (const callback of [...outputCallbacks]) {
      callback({ type: 'system', subtype: 'status', status: null })
      callback({
        type: 'control_request',
        request_id: 'late-permission-after-stop',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Bash',
          input: { command: 'echo stale' },
        },
      })
      callback({
        type: 'system',
        subtype: 'task_progress',
        task_id: 'late-agent-progress-after-stop',
        task_type: 'local_agent',
        description: 'Stale Agent progress',
      })
    }

    const cancellation = {
      type: 'control_cancel_request',
      request_id: 'permission-cancelled-by-stop',
    }
    for (const callback of [...outputCallbacks]) callback(cancellation)

    for (const ws of [first, second]) {
      const sent = ws.sent.map((payload) => JSON.parse(payload))
      expect(sent).not.toContainEqual(expect.objectContaining({
        type: 'permission_request',
        requestId: 'late-permission-after-stop',
      }))
      expect(sent).not.toContainEqual(expect.objectContaining({
        type: 'status',
        state: 'thinking',
      }))
      expect(sent).not.toContainEqual(expect.objectContaining({
        type: 'status',
        state: 'tool_executing',
      }))
      expect(sent).not.toContainEqual(expect.objectContaining({
        type: 'system_notification',
        subtype: 'task_progress',
      }))
      expect(sent).toContainEqual({
        type: 'permission_resolved',
        requestId: 'permission-cancelled-by-stop',
        permissionType: 'tool',
      })
    }
  })

  it('keeps disconnected sessions alive longer while user input is pending', () => {
    const sessionId = `permission-disconnect-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const setTimeoutSpy = mockTimeout(() => 0)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([
      {
        requestId: 'request-ask-1',
        toolName: 'AskUserQuestion',
        toolUseId: 'tool-ask-1',
        input: { questions: [] },
      },
    ])

    handleWebSocket.open(ws)
    setTimeoutSpy.mockClear()

    handleWebSocket.close(ws, 1006, 'renderer reconnecting')

    expect(setTimeoutSpy).toHaveBeenCalled()
    expect(setTimeoutSpy.mock.calls[0]?.[1]).toBeGreaterThan(30_000)
  })

  it('bounds an active turn waiting on permission after the last client disconnects', () => {
    const sessionId = `active-permission-disconnect-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const setTimeoutSpy = mockTimeout(() => 0)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([
      {
        requestId: 'request-bash-1',
        toolName: 'Bash',
        input: { command: 'echo hello' },
      },
    ])
    const output = mockSessionOutput()
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {})

    handleWebSocket.open(ws)
    __markActiveTurnForTests(sessionId)
    setTimeoutSpy.mockClear()

    handleWebSocket.close(ws, 1006, 'permission prompt abandoned')

    expect(setTimeoutSpy).toHaveBeenCalledTimes(1)
    expect(setTimeoutSpy.mock.calls[0]?.[1]).toBe(31 * 60_000)
    expect(output.callback).not.toBeNull()

    const expirePermissionWait = setTimeoutSpy.mock.calls[0]?.[0]
    expirePermissionWait?.()
    expect(stopSession).toHaveBeenCalledWith(sessionId)
  })

  it('starts the permission cleanup bound when disconnect happens before the turn is sent', () => {
    const sessionId = `late-permission-disconnect-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const setTimeoutSpy = mockTimeout(() => 0)
    const pendingRequests = spyOn(conversationService, 'getPendingPermissionRequests')
      .mockReturnValue([])
    let cliSessionReady = false
    // ConversationService.onOutput is a no-op until startSession has inserted the session.
    const output = mockSessionOutput(() => cliSessionReady)
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})

    handleWebSocket.open(ws)
    // Mirrors the real H5 race: user_message has synchronously claimed the
    // turn, but CLI startup has not completed and messageSent is still false.
    __registerPendingUserTurnForTests(sessionId)
    setTimeoutSpy.mockClear()
    handleWebSocket.close(ws, 1006, 'renderer closed before permission prompt')

    expect(setTimeoutSpy).not.toHaveBeenCalled()
    expect(output.callback).toBeNull()

    // CLI startup finishes while the H5 tab remains closed. handleUserMessage
    // refreshes the watcher immediately before sending the queued turn.
    cliSessionReady = true
    __refreshDisconnectedTurnCleanupWatcherForTests(sessionId)
    expect(output.callback).not.toBeNull()

    pendingRequests.mockReturnValue([{
      requestId: 'late-request-1',
      toolName: 'Bash',
      input: { command: 'echo later' },
    }])
    output.emit({
      type: 'control_request',
      request_id: 'late-request-1',
      request: { subtype: 'can_use_tool', tool_name: 'Bash' },
    })

    expect(setTimeoutSpy).toHaveBeenCalledTimes(1)
    expect(setTimeoutSpy.mock.calls[0]?.[1]).toBe(31 * 60_000)
  })

  it('does not forward prewarm startup status to a reconnecting client', async () => {
    const sessionId = `prewarm-reconnect-${crypto.randomUUID()}`
    const second = makeClientSocket(sessionId)

    __markPrewarmPendingForTests(sessionId)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getRecentSdkMessages').mockReturnValue([])
    const output = mockSessionOutput()
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    spyOn(conversationService, 'clearOutputCallbacks').mockImplementation(output.clear)

    handleWebSocket.open(second)
    output.callback?.({
      type: 'stream_event',
      event: { type: 'message_start' },
    })

    const secondMessages = second.sent.map((payload) => JSON.parse(payload))
    expect(secondMessages).not.toContainEqual({ type: 'status', state: 'thinking' })
  })

  it('keeps a running session alive on disconnect and cleans up only after the turn finishes (issue #764)', () => {
    const sessionId = `running-disconnect-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const setTimeoutSpy = spyOn(globalThis, 'setTimeout')
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])

    const output = mockSessionOutput()
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})

    handleWebSocket.open(ws)
    __markActiveTurnForTests(sessionId)
    setTimeoutSpy.mockClear()

    // Last client disconnects while the turn is still running: no kill timer,
    // just a turn-completion watcher.
    handleWebSocket.close(ws, 1006, 'phone locked screen')
    expect(setTimeoutSpy).not.toHaveBeenCalled()
    expect(stopSession).not.toHaveBeenCalled()
    expect(output.callback).not.toBeNull()

    // Turn finishes while still disconnected → now the idle grace timer starts.
    output.emit({ type: 'result', subtype: 'success' })
    expect(setTimeoutSpy).toHaveBeenCalled()
    // Timer body still hasn't run, so the process is not killed yet.
    expect(stopSession).not.toHaveBeenCalled()
  })

  it('keeps a disconnected CLI alive through an internal Agent follow-up after the user result', () => {
    const sessionId = `cli-follow-up-disconnect-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const setTimeoutSpy = mockTimeout(() => 321)
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'hasSession').mockReturnValue(true)

    const outputCallbacks: Array<(cliMsg: any) => void> = []
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.push(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})

    handleWebSocket.open(ws)
    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'session_state_changed',
      state: 'running',
    })
    setTimeoutSpy.mockClear()

    // An SDK result can precede the CLI's internally queued Agent-summary
    // turn. The authoritative idle event, not that intermediate result, owns
    // disconnected cleanup.
    handleWebSocket.close(ws, 1006, 'runner reached its observation deadline')
    expect(setTimeoutSpy).not.toHaveBeenCalled()
    expect(stopSession).not.toHaveBeenCalled()
    expect(outputCallbacks).toHaveLength(2)

    outputCallbacks[1]?.({ type: 'result', subtype: 'success' })
    expect(setTimeoutSpy).not.toHaveBeenCalled()

    outputCallbacks[1]?.({
      type: 'system',
      subtype: 'session_state_changed',
      state: 'idle',
    })
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1)
    expect(stopSession).not.toHaveBeenCalled()

    const expireIdleGrace = setTimeoutSpy.mock.calls[0]?.[0]
    expireIdleGrace?.()
    expect(stopSession).toHaveBeenCalledWith(sessionId)
  })

  it('keeps the last disconnected client session alive until all background tasks finish', () => {
    const sessionId = `background-task-disconnect-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId, 'pet')
    const setTimeoutSpy = mockTimeout(() => 0)
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'hasSession').mockReturnValue(true)

    const outputCallbacks: Array<(cliMsg: any) => void> = []
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.push(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})

    handleWebSocket.open(ws)
    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'task_started',
      task_id: 'agent-task-1',
      tool_use_id: 'agent-tool-1',
      description: 'Verify the desktop app',
      task_type: 'local_agent',
    })
    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'shell-task-1',
      tool_use_id: 'shell-tool-1',
      status: 'running',
      output_file: '',
      summary: 'Running the focused tests',
    })
    setTimeoutSpy.mockClear()

    handleWebSocket.close(ws, 1000, 'pet closed')

    expect(setTimeoutSpy).not.toHaveBeenCalled()
    expect(stopSession).not.toHaveBeenCalled()
    expect(outputCallbacks).toHaveLength(2)

    outputCallbacks[1]?.({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'agent-task-1',
      tool_use_id: 'agent-tool-1',
      status: 'completed',
      output_file: '',
      summary: 'Desktop verification passed',
    })

    expect(setTimeoutSpy).toHaveBeenCalledTimes(1)
    expect(setTimeoutSpy.mock.calls[0]?.[1]).toBe(31 * 60_000)
    expect(stopSession).not.toHaveBeenCalled()

    outputCallbacks[1]?.({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'shell-task-1',
      tool_use_id: 'shell-tool-1',
      status: 'completed',
      output_file: '',
      summary: 'Focused tests passed',
    })

    expect(setTimeoutSpy).toHaveBeenCalledTimes(2)
    expect(setTimeoutSpy.mock.calls[1]?.[1]).toBe(30_000)
    expect(stopSession).not.toHaveBeenCalled()

    const expireIdleGrace = setTimeoutSpy.mock.calls[1]?.[0]
    expireIdleGrace?.()
    expect(stopSession).toHaveBeenCalledWith(sessionId)
  })

  it('arms disconnected cleanup after a stopped Agent bookend finishes persisting', async () => {
    const sessionId = `stopped-agent-disconnect-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId, 'pet')
    const setTimeoutSpy = mockTimeout(() => 789)
    const clearTimeoutSpy = spyOn(globalThis, 'clearTimeout').mockImplementation(() => {})
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    const requestControl = spyOn(conversationService, 'requestControl').mockResolvedValue({})
    const archiveRemoteSession = spyOn(teleportApi, 'archiveRemoteSession').mockResolvedValue()
    const outputCallbacks: Array<(cliMsg: any) => void> = []
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.push(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    let resolveAppend: (() => void) | undefined
    const append = spyOn(sessionService, 'appendSessionTaskNotification')
      .mockImplementationOnce(() => new Promise<void>((resolve) => {
        resolveAppend = resolve
      }))
      .mockResolvedValue()
    __setDisconnectGraceMsForTests(1_234)

    handleWebSocket.open(ws)
    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'task_started',
      task_id: 'agent-task-stop-disconnect',
      tool_use_id: 'agent-tool-stop-disconnect',
      description: 'Stop while renderer closes',
      task_type: 'local_agent',
    })
    setTimeoutSpy.mockClear()

    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    await flushMicrotasks()
    expect(append).toHaveBeenCalledTimes(1)

    handleWebSocket.close(ws, 1000, 'renderer closed during stop persistence')
    expect(outputCallbacks).toHaveLength(2)
    setTimeoutSpy.mockClear()

    resolveAppend?.()
    await flushMicrotasks()

    expect(setTimeoutSpy).toHaveBeenCalledTimes(1)
    expect(setTimeoutSpy.mock.calls[0]?.[1]).toBe(1_234)
    expect(outputCallbacks).toHaveLength(3)

    setTimeoutSpy.mockClear()
    clearTimeoutSpy.mockClear()
    outputCallbacks.at(-1)?.({
      type: 'system',
      subtype: 'task_started',
      task_id: 'late-remote-agent-after-disconnect',
      tool_use_id: 'late-remote-agent-tool-after-disconnect',
      description: 'Spawned after the stopped bookend',
      task_type: 'remote_agent',
      remote_session_id: 'late-remote-session-after-disconnect',
    })
    await flushMicrotasks()

    expect(requestControl).toHaveBeenCalledWith(sessionId, {
      subtype: 'stop_task',
      task_id: 'late-remote-agent-after-disconnect',
    }, 3_000)
    expect(archiveRemoteSession).toHaveBeenCalledWith(
      'late-remote-session-after-disconnect',
      { timeoutMs: 1_500 },
    )
    expect(clearTimeoutSpy).toHaveBeenCalledWith(789)
    expect(setTimeoutSpy.mock.calls.filter((call) => call[1] === 1_234)).toHaveLength(1)
  })

  it('persists a local Agent terminal event observed only after Stop disconnects', async () => {
    const sessionId = `stopped-local-agent-disconnect-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const outputCallbacks: Array<(cliMsg: any) => void> = []
    mockTimeout(() => 789)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.push(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    spyOn(conversationService, 'requestControl').mockImplementation(
      () => new Promise<Record<string, unknown>>(() => {}),
    )
    const append = spyOn(sessionService, 'appendSessionTaskNotification').mockResolvedValue()

    handleWebSocket.open(ws)
    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'task_started',
      task_id: 'local-agent-terminal-after-disconnect',
      tool_use_id: 'local-agent-terminal-after-disconnect-tool',
      description: 'Stop while the renderer disconnects',
      task_type: 'local_agent',
    })
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    await flushMicrotasks()

    handleWebSocket.close(ws, 1006, 'renderer disconnected before local terminal')
    expect(outputCallbacks.length).toBeGreaterThanOrEqual(2)
    outputCallbacks.at(-1)?.({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'local-agent-terminal-after-disconnect',
      tool_use_id: 'local-agent-terminal-after-disconnect-tool',
      task_type: 'local_agent',
      status: 'stopped',
    })
    await flushMicrotasks()

    expect(append).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      taskId: 'local-agent-terminal-after-disconnect',
      toolUseId: 'local-agent-terminal-after-disconnect-tool',
      status: 'stopped',
    }))
  })

  it('cancels an armed idle timer when a background task starts late', () => {
    const sessionId = `late-background-task-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId, 'pet')
    const setTimeoutSpy = mockTimeout(() => 123)
    const clearTimeoutSpy = spyOn(globalThis, 'clearTimeout').mockImplementation(() => {})
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    const outputCallbacks: Array<(cliMsg: any) => void> = []
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.push(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})

    handleWebSocket.open(ws)
    setTimeoutSpy.mockClear()
    handleWebSocket.close(ws, 1000, 'pet closed while idle')

    expect(setTimeoutSpy).toHaveBeenCalledTimes(1)
    expect(outputCallbacks).toHaveLength(2)
    outputCallbacks[1]?.({
      type: 'system',
      subtype: 'task_started',
      task_id: 'late-task-1',
      tool_use_id: 'late-tool-1',
      description: 'Started after the idle timer was armed',
      task_type: 'local_agent',
    })

    expect(clearTimeoutSpy).toHaveBeenCalledWith(123)
    expect(stopSession).not.toHaveBeenCalled()

    outputCallbacks[1]?.({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'late-task-1',
      tool_use_id: 'late-tool-1',
      status: 'completed',
      output_file: '',
      summary: 'Late task completed',
    })

    expect(setTimeoutSpy).toHaveBeenCalledTimes(2)
    const expireIdleGrace = setTimeoutSpy.mock.calls[1]?.[0]
    expireIdleGrace?.()
    expect(stopSession).toHaveBeenCalledWith(sessionId)
  })

  it('keeps the pending-permission disconnect bound when a background task starts late', () => {
    const sessionId = `permission-bound-background-task-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId, 'pet')
    const setTimeoutSpy = mockTimeout(() => 456)
    const clearTimeoutSpy = spyOn(globalThis, 'clearTimeout').mockImplementation(() => {})
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([{
      requestId: 'permission-1',
      toolName: 'Bash',
      input: { command: 'echo pending' },
    }])
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    const outputCallbacks: Array<(cliMsg: any) => void> = []
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.push(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})

    handleWebSocket.open(ws)
    __markActiveTurnForTests(sessionId)
    setTimeoutSpy.mockClear()
    clearTimeoutSpy.mockClear()
    handleWebSocket.close(ws, 1000, 'pet closed while awaiting permission')

    expect(setTimeoutSpy).toHaveBeenCalledTimes(1)
    expect(setTimeoutSpy.mock.calls[0]?.[1]).toBe(31 * 60_000)
    expect(outputCallbacks).toHaveLength(2)

    outputCallbacks[1]?.({
      type: 'system',
      subtype: 'task_started',
      task_id: 'late-task-with-permission-1',
      tool_use_id: 'late-tool-with-permission-1',
      description: 'Started while permission was pending',
      task_type: 'local_agent',
    })

    expect(clearTimeoutSpy).not.toHaveBeenCalledWith(456)
    const expirePermissionBound = setTimeoutSpy.mock.calls[0]?.[0]
    expirePermissionBound?.()
    expect(stopSession).toHaveBeenCalledWith(sessionId)
  })

  it('uses the configured disconnect grace period for an idle session', () => {
    const sessionId = `idle-disconnect-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    __setDisconnectGraceMsForTests(120_000)
    const setTimeoutSpy = mockTimeout(() => 0)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])

    handleWebSocket.open(ws)
    setTimeoutSpy.mockClear()

    handleWebSocket.close(ws, 1006, 'tab closed')

    expect(setTimeoutSpy).toHaveBeenCalled()
    expect(setTimeoutSpy.mock.calls[0]?.[1]).toBe(120_000)
  })

  it('does not start the idle timer if the client reconnects before the turn finishes', () => {
    const sessionId = `reconnect-mid-turn-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const reconnected = makeClientSocket(sessionId)
    const setTimeoutSpy = spyOn(globalThis, 'setTimeout')
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'hasSession').mockReturnValue(true)

    const output = mockSessionOutput()
    const removeOutputCallback = spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})

    handleWebSocket.open(ws)
    __markActiveTurnForTests(sessionId)
    handleWebSocket.close(ws, 1006, 'phone locked screen')
    expect(output.callback).not.toBeNull()

    // Reconnect tears down the watcher before the turn completes.
    handleWebSocket.open(reconnected)
    expect(removeOutputCallback).toHaveBeenCalled()
    setTimeoutSpy.mockClear()

    // A late result must not schedule cleanup now that a client is back.
    output.emit({ type: 'result', subtype: 'success' })
    expect(setTimeoutSpy).not.toHaveBeenCalled()
  })

  it('reports authoritative turn state when a reconnected client asks to reconcile', () => {
    const runningSessionId = `sync-running-${crypto.randomUUID()}`
    const runningSocket = makeClientSocket(runningSessionId)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])

    handleWebSocket.open(runningSocket)
    __markActiveTurnForTests(runningSessionId)
    runningSocket.sent.length = 0
    handleWebSocket.message(runningSocket, JSON.stringify({ type: 'sync_state' }))

    expect(runningSocket.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'session_state',
      turnState: 'running',
      activeBackgroundTaskIds: [],
    })

    const idleSessionId = `sync-idle-${crypto.randomUUID()}`
    const idleSocket = makeClientSocket(idleSessionId)
    handleWebSocket.open(idleSocket)
    idleSocket.sent.length = 0
    handleWebSocket.message(idleSocket, JSON.stringify({ type: 'sync_state' }))

    expect(idleSocket.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'session_state',
      turnState: 'idle',
      activeBackgroundTaskIds: [],
    })
  })

  it('terminates the desktop turn when user-message handling throws unexpectedly', async () => {
    const sessionId = `user-message-failure-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(sessionService, 'getCustomTitle').mockRejectedValue(
      new Error('metadata store unavailable'),
    )

    handleWebSocket.open(ws)
    ws.sent.length = 0
    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: 'continue the long task',
    }))
    await new Promise((resolve) => setTimeout(resolve, 0))

    const messages = ws.sent.map((payload) => JSON.parse(payload))
    expect(messages).toContainEqual({
      type: 'error',
      message: 'The request could not be started. Please retry.',
      code: 'USER_TURN_FAILED',
      retryable: true,
    })
    expect(messages).toContainEqual({ type: 'status', state: 'idle' })

    ws.sent.length = 0
    handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'session_state',
      turnState: 'idle',
      activeBackgroundTaskIds: [],
    })
  })

  it('delivers the first message and its title when the title lookup races a transcript rewrite', async () => {
    const sessionId = `title-history-changed-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'onOutput').mockImplementation(() => {})
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    const sendMessage = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    const reconnectTitle = spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    handleWebSocket.open(ws)
    await flushMicrotasks()
    reconnectTitle.mockRestore()

    // The first metadata read is overtaken by the startup placeholder rewrite.
    let rejectRacingRead!: (error: Error) => void
    const getCustomTitle = spyOn(sessionService, 'getCustomTitle')
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRacingRead = reject }))
      .mockResolvedValue(null)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue({
      filePath: '/tmp/fresh-session.jsonl', projectDir: '/tmp', workDir: '/tmp',
      transcriptMessageCount: 0, customTitle: null,
    })
    const appendAiTitle = spyOn(sessionService, 'appendAiTitle').mockResolvedValue(undefined)
    ws.sent.length = 0
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'Summarize the release notes' }))
    for (let i = 0; i < 100 && !rejectRacingRead; i++) await flushMicrotasks()
    rejectRacingRead(new ApiError(409, 'Session changed during recovery; retry', 'HISTORY_CHANGED'))
    for (let i = 0; i < 200 && sendMessage.mock.calls.length === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 1))
    }
    await flushMicrotasks(30)

    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(sendMessage.mock.calls[0]?.[1]).toBe('Summarize the release notes')
    const messages = ws.sent.map(payload => JSON.parse(payload))
    expect(messages.filter(message => message.type === 'error')).toEqual([])
    expect(appendAiTitle).toHaveBeenCalledWith(sessionId, 'Summarize the release notes')
    expect(messages).toContainEqual({ type: 'session_title_updated', sessionId, title: 'Summarize the release notes' })
    expect(getCustomTitle.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('still delivers the turn when the optional title lookup keeps reporting a rewrite', async () => {
    const sessionId = `title-history-churn-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'onOutput').mockImplementation(() => {})
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    const sendMessage = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    const reconnectTitle = spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    handleWebSocket.open(ws)
    await flushMicrotasks()
    reconnectTitle.mockRestore()
    spyOn(sessionService, 'getCustomTitle').mockRejectedValue(
      new ApiError(409, 'Session changed during recovery; retry', 'HISTORY_CHANGED'),
    )
    ws.sent.length = 0
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'keep going' }))
    for (let i = 0; i < 500 && sendMessage.mock.calls.length === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 1))
    }
    await flushMicrotasks(30)

    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(ws.sent.map(payload => JSON.parse(payload)).filter(message => message.type === 'error')).toEqual([])
  })

  it.each(['maintenance', 'metadata failure', 'rewind', 'unknown code', 'transition'])('correlates a CLI input rejected before dispatch (%s)', async reason => {
    const sessionId = crypto.randomUUID()
    const sender = makeClientSocket(sessionId)
    const peer = makeClientSocket(sessionId)
    const title = spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    handleWebSocket.open(sender)
    handleWebSocket.open(peer)
    if (reason === 'metadata failure') title.mockRejectedValue(new Error('Metadata unavailable'))
    if (reason === 'unknown code') title.mockRejectedValue(ApiError.badRequest('Invalid metadata'))
    const clientMessageId = crypto.randomUUID()
    const submit = () => handleWebSocket.message(sender, JSON.stringify({ type: 'user_message', content: 'hello', clientMessageId }))
    if (reason === 'rewind') {
      await withSessionRewind(sessionId, undefined, async () => submit())
    } else if (reason === 'transition') {
      const transition = Promise.withResolvers<void>()
      const waiting = __enqueueRuntimeTransitionForTests(sessionId, transition.promise)
      handleWebSocket.message(sender, JSON.stringify({ type: 'user_message', content: 'first', clientMessageId: 'older' }))
      await flushMicrotasks()
      submit()
      await flushMicrotasks()
      transition.reject(new Error('Provider switch failed'))
      await expect(waiting).rejects.toThrow('Provider switch failed')
    } else {
      submit()
    }
    if (reason === 'maintenance') migrationMaintenance.begin()
    await migrationMaintenance.drain()

    const code = reason === 'maintenance' ? 'MIGRATION_IN_PROGRESS' : 'USER_TURN_FAILED'
    expect(send).not.toHaveBeenCalled()
    const frames = sender.sent.map(raw => JSON.parse(raw))
    expect(frames.filter(frame => frame.type === 'status' && frame.state === 'idle')).toHaveLength(1)
    expect(frames.filter(frame => frame.type === 'error')).toEqual([
      ...(reason === 'transition' ? [expect.objectContaining({ code: 'RUNTIME_BUSY', clientMessageId: 'older' })] : []),
      expect.objectContaining({ code, clientMessageId, retryable: true }),
    ])
    expect(peer.sent.map(raw => JSON.parse(raw)).some(frame => frame.type === 'error' || frame.clientMessageId)).toBe(false)
  })

  it.each(['SESSION_WORKER_CAPACITY', 'CONFLICT', 'CUSTOM_ADMISSION_FAILURE'])('correlates a CLI admission error using desktop codes (%s)', async code => {
    const sessionId = crypto.randomUUID()
    const sender = makeClientSocket(sessionId)
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
    handleWebSocket.open(sender)
    const dispose = registerSessionTurnAdmissionGuard(async () => { throw new ApiError(409, 'Admission failed', code) })
    try {
      for (const clientMessageId of ['draft', undefined]) {
        handleWebSocket.message(sender, JSON.stringify({ type: 'user_message', content: 'hello', clientMessageId }))
        await migrationMaintenance.drain()
      }
      expect(send).not.toHaveBeenCalled()
      const failure = { type: 'error', message: 'Admission failed', retryable: true }
      expect(sender.sent.map(raw => JSON.parse(raw)).filter(frame => frame.type === 'error')).toEqual([
        { ...failure, clientMessageId: 'draft', code: code === 'CUSTOM_ADMISSION_FAILURE' ? 'USER_TURN_FAILED' : code },
        { ...failure, code },
      ])
    } finally {
      dispose()
    }
  })

  it.each([
    'WORKDIR_INVALID', 'CLI_AUTH_REQUIRED', 'CLI_SESSION_CONFLICT', 'LEAN_CAPABILITY_UNAVAILABLE',
    'SESSION_ENGINE_UNAVAILABLE', 'CLI_START_FAILED', 'CLI_SPAWN_FAILED', 'SESSION_DELETED',
  ] as const)('correlates the original CLI startup error only for the sender (%s)', async code => {
    const sessionId = crypto.randomUUID()
    const sender = makeClientSocket(sessionId)
    const peer = makeClientSocket(sessionId)
    const clientMessageId = crypto.randomUUID()
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
    spyOn(sessionService, 'getSessionWorkDir').mockResolvedValue('/tmp')
    spyOn(conversationService, 'hasSession').mockReturnValue(false)
    mockSavedDeepSeekProvider()
    spyOn(ProviderService.prototype, 'getManagedSettings').mockResolvedValue({})
    spyOn(ProviderService.prototype, 'getProvider').mockRejectedValue(new Error('No saved effort'))
    spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue({})
    spyOn(SettingsService.prototype, 'getPermissionMode').mockResolvedValue('default')
    const retryable = code === 'WORKDIR_INVALID'
    const failure = code === 'CLI_START_FAILED'
      ? new Error('Startup refused')
      : new ConversationStartupError('Startup refused', code, retryable)
    const start = spyOn(conversationService, 'startSession').mockRejectedValue(failure)
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    handleWebSocket.open(sender)
    handleWebSocket.open(peer)
    handleWebSocket.message(sender, JSON.stringify({ type: 'user_message', content: 'hello', clientMessageId }))
    await migrationMaintenance.drain()

    expect(start).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
    expect(sender.sent.map(raw => JSON.parse(raw)).filter(frame => ['status', 'error'].includes(frame.type))).toEqual([
      expect.objectContaining({ type: 'status', state: 'thinking', clientMessageId }),
      {
        type: 'error', code, retryable, clientMessageId,
        message: expect.stringContaining('Startup refused\n\nDesktop service diagnostics:'),
      },
      { type: 'status', state: 'idle' },
    ])
    expect(peer.sent.map(raw => JSON.parse(raw)).some(frame => frame.type === 'error' || frame.clientMessageId)).toBe(false)
  })

  it.each([
    'refused', 'unrelated input', 'admission changed', 'committed', 'replay', 'input started', 'consumed',
    'unknown', 'maintenance after write', 'reply anchor', 'invalid id', 'disconnected',
  ])('correlates a CLI send error only for a proven unsent prompt (%s)', async outcome => {
    const sessionId = crypto.randomUUID()
    const sender = makeClientSocket(sessionId)
    const peer = makeClientSocket(sessionId)
    const clientMessageId = outcome === 'invalid id' ? 'invalid id' : crypto.randomUUID()
    const replyAnchor = outcome === 'reply anchor' ? 'thread' : undefined
    const callbacks = new Set<(frame: object) => void>()
    const emit = (frame: object) => { for (const callback of [...callbacks]) callback(frame) }
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation((_id, callback) => { callbacks.add(callback) })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_id, callback) => { callbacks.delete(callback) })
    const send = spyOn(conversationService, 'sendMessage').mockImplementation(async (_id, _text, _files, options) => {
      const uuid = options!.messageUuid!
      if (outcome === 'unknown') throw new Error('Lost write acknowledgement')
      if (outcome === 'maintenance after write') {
        options?.onCommitted?.()
        throw new ApiError(503, 'Maintenance after dispatch', 'MIGRATION_IN_PROGRESS')
      }
      if (outcome === 'disconnected') handleWebSocket.close(sender, 1006, 'window closed')
      if (outcome === 'committed') options?.onCommitted?.()
      if (outcome === 'replay') emit({ type: 'user', isReplay: true, uuid, message: { role: 'user', content: 'hello' } })
      if (outcome === 'input started' || outcome === 'unrelated input') {
        const input = outcome === 'input started' ? uuid : crypto.randomUUID()
        emit({ type: 'system', subtype: 'input_turn_start', message_uuids: [input] })
      }
      if (outcome === 'consumed') {
        emit({ type: 'system', subtype: 'session_message_receipt', status: 'consumed', source_uuid: uuid })
        emit({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
      }
      if (outcome === 'admission changed' || outcome === 'consumed' || outcome === 'committed') {
        // Starting and retiring a host invalidates the lease held by this send.
        const dispose = registerSessionTurnAdmissionGuard(async () => { throw new Error('No capacity') })
        dispose()
      }
      return false
    })
    handleWebSocket.open(sender)
    handleWebSocket.open(peer)
    handleWebSocket.message(sender, JSON.stringify({ type: 'user_message', content: 'hello', clientMessageId, replyAnchor }))
    await migrationMaintenance.drain()

    expect(send).toHaveBeenCalledTimes(1)
    const frames = sender.sent.map(raw => JSON.parse(raw))
    const errors = frames.filter(frame => frame.type === 'error')
    expect(errors).toHaveLength(1)
    const uncertain = outcome === 'unknown' || outcome === 'maintenance after write'
    const code = uncertain ? 'USER_TURN_FAILED'
      : outcome === 'admission changed' ? 'SESSION_ADMISSION_CHANGED' : 'CLI_NOT_RUNNING'
    const refused = ['refused', 'unrelated input', 'admission changed'].includes(outcome)
    expect(errors[0].code).toBe(code)
    expect(errors[0].replyAnchor).toBe(replyAnchor)
    expect(errors[0].clientMessageId).toBe(refused ? clientMessageId : undefined)
    expect(errors[0].retryable === true).toBe(outcome === 'admission changed')
    if (uncertain) {
      expect(errors[0].retryable).toBe(false)
      expect(errors[0].message).not.toContain('Please retry')
    }
    expect(frames.at(-1)).toEqual({ type: 'status', state: 'idle' })
    expect(peer.sent.map(raw => JSON.parse(raw)).some(frame => frame.type === 'error' || frame.clientMessageId)).toBe(false)
  })

  it('returns a superseded CLI prompt only to its sender and keeps the replacement running', async () => {
    const sessionId = crypto.randomUUID()
    const first = makeClientSocket(sessionId)
    const second = makeClientSocket(sessionId)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'onOutput').mockImplementation(() => {})
    const delivered = deferred<string>()
    const send = spyOn(conversationService, 'sendMessage').mockImplementation(async (_id, _text, _files, options) => {
      options?.onCommitted?.()
      delivered.resolve(options!.messageUuid!)
      return true
    })
    handleWebSocket.open(first)
    handleWebSocket.open(second)
    const clientMessageId = crypto.randomUUID()
    const winner = crypto.randomUUID()
    const prompt = (id: string, path: string) => JSON.stringify({
      type: 'user_message', content: 'same', clientMessageId: id, attachments: [{ type: 'file', path }],
    })
    handleWebSocket.message(first, prompt(clientMessageId, '/first.txt'))
    handleWebSocket.message(second, prompt(winner, '/second.txt'))
    const committed = await delivered.promise
    handleWebSocket.message(first, JSON.stringify({ type: 'sync_state' }))
    const frames = first.sent.map(raw => JSON.parse(raw))
    const winningFrames = second.sent.map(raw => JSON.parse(raw))
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]?.[2]).toEqual([{ type: 'file', path: '/second.txt' }])
    expect(winningFrames).toContainEqual(expect.objectContaining({ type: 'status', clientMessageId: winner, stopTurnId: committed }))
    expect(frames.find(frame => frame.clientMessageId === clientMessageId && frame.type === 'status')?.stopTurnId).toEqual(expect.any(String))
    expect(frames.filter(frame => frame.type === 'error')).toEqual([
      expect.objectContaining({ code: 'RUNTIME_BUSY', clientMessageId }),
    ])
    expect(frames).not.toContainEqual({ type: 'status', state: 'idle' })
    expect(frames).toContainEqual(expect.objectContaining({ type: 'session_state', turnState: 'running', stopTurnId: committed }))
    expect(winningFrames.filter(frame => frame.type === 'error')).toEqual([])
    expect(winningFrames.some(frame => frame.clientMessageId === clientMessageId)).toBe(false)
    expect(frames.some(frame => frame.clientMessageId === winner)).toBe(false)
  })

  it.each(['committed', 'unknown', 'vetoed', 'refused', 'late replay', 'late start', 'late receipt'] as const)('only returns an in-flight CLI input after a proven veto (%s)', async outcome => {
    const sessionId = crypto.randomUUID()
    const ws = makeClientSocket(sessionId)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    const callbacks = new Set<(frame: object) => void>()
    spyOn(conversationService, 'onOutput').mockImplementation((_id, callback) => { callbacks.add(callback) })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_id, callback) => { callbacks.delete(callback) })
    const started = deferred()
    const release = deferred()
    const replacement = deferred()
    const send = spyOn(conversationService, 'sendMessage').mockImplementation(async (_id, text, _files, options) => {
      if (text === 'guide') {
        options?.onCommitted?.()
        replacement.resolve()
        return true
      }
      if (outcome === 'committed') options?.onCommitted?.()
      started.resolve()
      await release.promise
      if (outcome === 'unknown') {
        options?.canSend?.()
        throw new Error('lost write acknowledgement')
      }
      if (outcome === 'refused') return false
      if (outcome.startsWith('late ')) {
        const uuid = options!.messageUuid
        const receipt = outcome === 'late replay'
          ? { type: 'user', isReplay: true, uuid, message: { role: 'user', content: text } }
          : outcome === 'late start'
            ? { type: 'system', subtype: 'input_turn_start', message_uuids: [uuid] }
            : { type: 'system', subtype: 'session_message_receipt', status: 'consumed', source_uuid: uuid }
        for (const callback of [...callbacks]) callback(receipt)
      }
      return outcome === 'committed' || !!options?.canSend?.()
    })
    handleWebSocket.open(ws)
    const clientMessageId = crypto.randomUUID()
    const refusals = () => ws.sent.map(raw => JSON.parse(raw)).filter(frame => frame.code === 'RUNTIME_BUSY')
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'original', clientMessageId }))
    await started.promise
    handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: 'guide', clientMessageId: crypto.randomUUID() }))
    await replacement.promise
    expect(refusals()).toEqual([])
    release.resolve()
    await migrationMaintenance.drain()
    const rejected = outcome === 'vetoed' || outcome === 'refused'
    expect(refusals().map(frame => frame.clientMessageId)).toEqual(rejected ? [clientMessageId] : [])
    expect(send.mock.calls.map(call => call[1])).toEqual(['original', 'guide'])
    expect(getSessionTurnState(sessionId)).toBe('running')
  })

  it('does not redirect a refusal when the CLI sender disconnects and a new window opens', async () => {
    const sessionId = crypto.randomUUID()
    const first = makeClientSocket(sessionId)
    const replacement = makeClientSocket(sessionId)
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue('Existing title')
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'onOutput').mockImplementation(() => {})
    const started = deferred()
    const release = deferred()
    const committed = deferred()
    const send = spyOn(conversationService, 'sendMessage').mockImplementation(async (_id, text, _files, options) => {
      if (text === 'waiting') {
        started.resolve()
        await release.promise
        return !!options?.canSend?.()
      }
      options?.onCommitted?.()
      committed.resolve()
      return true
    })
    handleWebSocket.open(first)
    handleWebSocket.open(replacement)
    handleWebSocket.message(first, JSON.stringify({ type: 'user_message', content: 'waiting', clientMessageId: 'original' }))
    await started.promise
    handleWebSocket.close(first, 1006, 'window closed')
    const reopened = makeClientSocket(sessionId)
    handleWebSocket.open(reopened)
    handleWebSocket.message(replacement, JSON.stringify({ type: 'user_message', content: 'next', clientMessageId: 'next' }))
    await committed.promise
    release.resolve()
    await flushMicrotasks()
    expect(await send.mock.results[0]!.value).toBe(false)
    const after = [...first.sent, ...reopened.sent, ...replacement.sent].map(raw => JSON.parse(raw))
    expect(after.some(frame => frame.code === 'RUNTIME_BUSY')).toBe(false)
    expect(getSessionTurnState(sessionId)).toBe('running')
  })

  it('does not let an older failed handler clear a newer active turn', async () => {
    const sessionId = `concurrent-user-message-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])

    const reconnectTitle = spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    handleWebSocket.open(ws)
    await flushMicrotasks()
    reconnectTitle.mockRestore()

    let rejectFirst!: (error: Error) => void
    let customTitleCalls = 0
    spyOn(sessionService, 'getCustomTitle').mockImplementation(() => {
      customTitleCalls++
      if (customTitleCalls === 1) {
        return new Promise((_resolve, reject) => {
          rejectFirst = reject
        })
      }
      return new Promise(() => {})
    })

    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: 'older turn',
    }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(customTitleCalls).toBe(1)

    handleWebSocket.message(ws, JSON.stringify({
      type: 'user_message',
      content: 'newer turn',
    }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(customTitleCalls).toBe(2)

    const frames = ws.sent.map(payload => JSON.parse(payload))
    expect(frames.some(frame => 'clientMessageId' in frame || frame.code === 'RUNTIME_BUSY')).toBe(false)
    const turnIds = frames.filter(frame => frame.stopTurnId).map(frame => frame.stopTurnId)
    expect(turnIds).toHaveLength(2)
    expect(turnIds[1]).not.toBe(turnIds[0])
    rejectFirst(new Error('older metadata request failed'))
    await new Promise((resolve) => setTimeout(resolve, 0))

    ws.sent.length = 0
    handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'session_state',
      turnState: 'running',
      stopTurnId: turnIds[1],
      activeBackgroundTaskIds: [],
    })
  })

  it('reaps a non-Agent background task when the user stops a background-only session', async () => {
    const sessionId = `stop-background-only-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    const outputCallbacks: Array<(cliMsg: any) => void> = []
    mockTimeout(() => 1)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.push(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})
    // The CLI reports the task as already evicted, so the Stop converges on a
    // terminal bookend rather than waiting for a notification that never comes.
    const requestControl = spyOn(conversationService, 'requestControl')
      .mockResolvedValue({ reason: 'not_found' })

    handleWebSocket.open(ws)
    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'task_started',
      task_id: 'orphan-bash-1',
      tool_use_id: 'orphan-bash-tool-1',
      description: 'Background shell that outlived the turn',
      task_type: 'local_bash',
    })
    await flushMicrotasks()
    ws.sent.length = 0

    // No foreground turn and no Agent task: before this fix the non-Agent task
    // was simply never asked to stop.
    handleWebSocket.message(ws, JSON.stringify({ type: 'stop_generation' }))
    await flushMicrotasks()

    expect(requestControl).toHaveBeenCalledWith(sessionId, {
      subtype: 'stop_task',
      task_id: 'orphan-bash-1',
    })
    expect(ws.sent.map((payload) => JSON.parse(payload))).toContainEqual({
      type: 'system_notification',
      subtype: 'task_notification',
      message: 'Background shell that outlived the turn stopped',
      data: expect.objectContaining({
        task_id: 'orphan-bash-1',
        tool_use_id: 'orphan-bash-tool-1',
        status: 'stopped',
      }),
    })
  })

  it('bounds a disconnected session kept alive only by a background task', () => {
    const sessionId = `background-task-ceiling-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    let nextTimerId = 0
    const timers: Array<{ id: number; callback: () => void; delayMs: number }> = []
    mockTimeout((callback, delayMs) => {
      const id = ++nextTimerId
      timers.push({ id, callback, delayMs: delayMs ?? 0 })
      return id
    })
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    const append = spyOn(sessionService, 'appendSessionTaskNotification').mockResolvedValue()
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    const outputCallbacks: Array<(cliMsg: any) => void> = []
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.push(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})

    handleWebSocket.open(ws)
    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'task_started',
      task_id: 'ceiling-bash-1',
      tool_use_id: 'ceiling-bash-tool-1',
      description: 'Never-ending background shell',
      task_type: 'local_bash',
    })
    handleWebSocket.close(ws, 1000, 'pet closed while a background task runs')
    expect(stopSession).not.toHaveBeenCalled()

    // The watcher sees the background task still running with no client left.
    outputCallbacks.at(-1)?.({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'ceiling-bash-1',
      tool_use_id: 'ceiling-bash-tool-1',
      task_type: 'local_bash',
      status: 'running',
    })

    const ceiling = timers.find((timer) => timer.delayMs === 31 * 60_000)
    expect(ceiling).toBeDefined()
    ceiling?.callback()

    expect(stopSession).toHaveBeenCalledWith(sessionId)
    expect(append).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      taskId: 'ceiling-bash-1',
      toolUseId: 'ceiling-bash-tool-1',
      status: 'failed',
    }))
  })

  it('cancels the background-task ceiling when a client reconnects', () => {
    const sessionId = `background-task-ceiling-reconnect-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    let nextTimerId = 0
    const timers: Array<{ id: number; callback: () => void; delayMs: number }> = []
    mockTimeout((callback, delayMs) => {
      const id = ++nextTimerId
      timers.push({ id, callback, delayMs: delayMs ?? 0 })
      return id
    })
    const clearTimeoutSpy = spyOn(globalThis, 'clearTimeout').mockImplementation(() => {})
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    const outputCallbacks: Array<(cliMsg: any) => void> = []
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.push(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})

    handleWebSocket.open(ws)
    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'task_started',
      task_id: 'ceiling-bash-reconnect-1',
      tool_use_id: 'ceiling-bash-reconnect-tool-1',
      description: 'Still watched by a returning client',
      task_type: 'local_bash',
    })
    handleWebSocket.close(ws, 1000, 'pet closed while a background task runs')
    outputCallbacks.at(-1)?.({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'ceiling-bash-reconnect-1',
      tool_use_id: 'ceiling-bash-reconnect-tool-1',
      task_type: 'local_bash',
      status: 'running',
    })

    const ceiling = timers.find((timer) => timer.delayMs === 31 * 60_000)
    expect(ceiling).toBeDefined()

    const reconnected = makeClientSocket(sessionId)
    handleWebSocket.open(reconnected)
    expect(clearTimeoutSpy).toHaveBeenCalledWith(ceiling?.id)

    // Even an already-queued ceiling must not kill a session a client is using.
    ceiling?.callback()
    expect(stopSession).not.toHaveBeenCalled()
  })

  it('reaps residual background tasks when the runtime is already gone at disconnect', () => {
    const sessionId = `dead-runtime-residual-${crypto.randomUUID()}`
    const ws = makeClientSocket(sessionId)
    mockTimeout(() => 0)
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    const append = spyOn(sessionService, 'appendSessionTaskNotification').mockResolvedValue()
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    const hasSession = spyOn(conversationService, 'hasSession').mockReturnValue(true)
    const outputCallbacks: Array<(cliMsg: any) => void> = []
    spyOn(conversationService, 'onOutput').mockImplementation((_sid, callback) => {
      outputCallbacks.push(callback)
    })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation(() => {})

    handleWebSocket.open(ws)
    outputCallbacks[0]?.({
      type: 'system',
      subtype: 'task_started',
      task_id: 'residual-bash-1',
      tool_use_id: 'residual-bash-tool-1',
      description: 'Task record left behind by a dead CLI',
      task_type: 'local_bash',
    })

    // The CLI died before the renderer closed, so no completion event will ever
    // arrive to clear this record.
    hasSession.mockReturnValue(false)
    handleWebSocket.close(ws, 1006, 'renderer closed after the CLI died')

    expect(append).toHaveBeenCalledWith(sessionId, expect.objectContaining({
      taskId: 'residual-bash-1',
      toolUseId: 'residual-bash-tool-1',
      status: 'failed',
    }))
    expect(stopSession).not.toHaveBeenCalled()
  })
})

describe('prewarm idle timer active-turn guard (issue #865 follow-up)', () => {
  afterEach(() => {
    __resetWebSocketHandlerStateForTests()
    mock.restore()
  })

  // Arm the prewarm idle timer the way markPrewarmed does, and return its fire
  // callback so a test can trigger it deterministically without waiting 5 min.
  function armPrewarmIdleTimer(sessionId: string): () => void {
    const setTimeoutSpy = mockTimeout(() => 0)
    __markPrewarmedForTests(sessionId)
    const fire = setTimeoutSpy.mock.calls.at(-1)?.[0]
    if (!fire) throw new Error('prewarm idle timer was not armed')
    return fire
  }

  it('does not kill a prewarmed session once a user turn is registered, even before messageSent flips (CLI-startup blind window)', () => {
    const sessionId = `prewarm-blind-window-${crypto.randomUUID()}`
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    const fire = armPrewarmIdleTimer(sessionId)

    // The concurrent prewarm_session/user_message race: the turn is registered
    // (activeUserTurns has it) but messageSent is still false during CLI startup
    // when the idle timer fires. The old isSessionTurnActive guard was blind to
    // this window — the turn-registered guard must catch it.
    __registerPendingUserTurnForTests(sessionId)
    fire()

    expect(stopSession).not.toHaveBeenCalled()
  })

  it('does not kill a prewarmed session with a fully active (messageSent) turn', () => {
    const sessionId = `prewarm-active-turn-${crypto.randomUUID()}`
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    const fire = armPrewarmIdleTimer(sessionId)

    __markActiveTurnForTests(sessionId)
    fire()

    expect(stopSession).not.toHaveBeenCalled()
  })

  it('keeps an unclaimed prewarm eligible when its idle timer fires before disconnect', () => {
    const sessionId = crypto.randomUUID()
    const client = makeClientSocket(sessionId)
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    const fire = armPrewarmIdleTimer(sessionId)
    handleWebSocket.open(client)
    fire()
    expect(() => assertSessionCanDiscardPlaceholder(sessionId)).toThrow()
    handleWebSocket.close(client, 1000, 'closed')
    expect(() => assertSessionCanDiscardPlaceholder(sessionId)).not.toThrow()
  })

  it('still reclaims a truly idle prewarmed session with no turn and no clients', () => {
    const sessionId = `prewarm-truly-idle-${crypto.randomUUID()}`
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    const fire = armPrewarmIdleTimer(sessionId)

    // No registered turn and no connected client → the reaper must still fire,
    // otherwise the timer's whole purpose (reclaiming idle prewarmed CLIs) is lost.
    fire()

    expect(stopSession).toHaveBeenCalledWith(sessionId)
  })
})

describe('resumable streams over the real session handler', () => {
  const STREAM = 'RRRRRRRRRRRRRRRRRRRRRR'
  afterEach(() => {
    __resetWebSocketHandlerStateForTests()
    __resetDisconnectGraceMsForTests()
    mock.restore()
  })

  function withOutput() {
    const callbacks = new Set<(cliMsg: any) => void>()
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getPendingPermissionRequests').mockReturnValue([])
    spyOn(conversationService, 'onOutput').mockImplementation((_id, callback) => { callbacks.add(callback) })
    spyOn(conversationService, 'removeOutputCallback').mockImplementation((_id, callback) => { callbacks.delete(callback) })
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    return callbacks
  }
  const frames = (ws: { sent: string[] }) => ws.sent.map(text => JSON.parse(text) as Record<string, unknown>)

  it.each([
    ['Read', 'pending'], ['Read', 'before receipt'], ['Read', 'after receipt'],
    ['AskUserQuestion', 'pending'], ['AskUserQuestion', 'before receipt'], ['AskUserQuestion', 'after receipt'],
    ['AskUserQuestion', 'image rejected'],
    ['Read', 'dropped'], ['AskUserQuestion', 'dropped'],
    ['AskUserQuestion', 'auto before receipt'], ['AskUserQuestion', 'auto after receipt'],
    ['AskUserQuestion', 'worker before receipt'], ['AskUserQuestion', 'worker after receipt'],
    ['AskUserQuestion', 'auto dropped'], ['AskUserQuestion', 'worker dropped'],
  ])('a cold phone sends only actionable %s decisions after desktop handoff (%s)', async (toolName, scenario) => {
    const sessionId = crypto.randomUUID()
    const worker = scenario.startsWith('worker ')
    const ownerId = worker ? crypto.randomUUID() : sessionId
    const outcome = scenario.replace(/^(auto|worker) /, '')
    const automatic = outcome !== scenario
    const requestId = 'approval'
    const question = toolName === 'AskUserQuestion'
    const uncertain = outcome === 'before receipt' || outcome === 'after receipt'
    const input = question
      ? { questions: [{ question: 'Which?', options: [{ label: 'blue' }, { label: 'red' }] }] }
      : { file_path: 'fixture.txt' }
    const pending = new Map([[requestId, {
      toolName, input, autoAnswerCancelled: !automatic,
      ...(automatic && { autoAnswerDeadline: Date.now() - 1 }),
      ...(worker && { agentId: 'reader@fixture', displayName: 'reader' }),
    }]])
    const received: unknown[] = []
    const dropped = outcome === 'dropped'
    let dropNext = dropped
    const sdkSend = mock((line: string) => {
      if (dropNext) {
        dropNext = false
        return 0
      }
      if (outcome === 'before receipt') throw new Error('SDK write failed')
      received.push(JSON.parse(line).response.response)
      if (outcome === 'after receipt') throw new Error('SDK receipt lost')
    })
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YQ==' } }
    const prepare = spyOn(conversationService, 'materializePermissionAttachments').mockResolvedValue([image])
    if (outcome === 'image rejected') prepare.mockRejectedValueOnce(new Error('Invalid image'))
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    const desktop = makeClientSocket(sessionId)
    const peer = makeClientSocket(sessionId)
    const sockets = createResumableSocketHandler(handleWebSocket, { epoch: 'test-epoch' })
    const decisions: unknown[] = []
    const wire: SocketLike = {
      readyState: 1, onopen: null, onmessage: null, onerror: null, onclose: null,
      send(raw) {
        const frame = JSON.parse(raw)
        if (frame.type === 'permission_response') decisions.push(frame)
        sockets.message(peer, raw)
      },
      close() { this.readyState = 3 },
    }
    const deliver = () => {
      for (const data of peer.sent.splice(0)) wire.onmessage?.({ data })
    }
    const phone = new SessionTransport({
      client: {
        host: { id: 'desk', name: 'Desktop', auth: 'lan', url: 'http://127.0.0.1:3456' },
        history: async () => ({ messages: [] }), verify: async () => ({ ok: true as const }),
      },
      sessionId, credential: 'fixture', platform: 'native', newStreamId: () => STREAM,
      socketFactory({ url }) {
        peer.data.resume = parseResumeRequest(new URL(url).searchParams)
        return wire
      },
      onState() {}, onConnection() {}, onError(error) { throw error },
    })
    const sessions = (conversationService as any).sessions
    const owner = {
      pendingPermissionRequests: pending, sdkSocket: { send: sdkSend },
      outputCallbacks: [], cliRuntime: { cliRuntimeId: 'bundled' }, sdkMessages: [],
      ...(worker && { teamWorker: { parentSessionId: sessionId, name: 'reader', teamName: 'fixture' } }),
    }
    sessions.set(ownerId, owner)
    if (worker) {
      sessions.set(sessionId, {
        pendingPermissionRequests: new Map(), outputCallbacks: [], cliRuntime: { cliRuntimeId: 'bundled' },
      })
    }
    try {
      handleWebSocket.open(desktop)
      if (automatic) {
        const history = { messages: [{ type: 'user', content: 'Choose blue.' }] }
        spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue({ autoQuestion: { enabled: true, timeoutMinutes: 1 } } as never)
        spyOn(sessionService, 'getSessionHistoryPage').mockResolvedValue(history as never)
        spyOn(sessionService, 'getSubagentTranscript').mockResolvedValue(history as never)
        spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
        const decide = spyOn(questionDecision, 'decideAutoQuestionAnswers').mockResolvedValue({ 'Which?': 'blue' })
        await (conversationService as any).autoAnswerQuestion(ownerId, owner, requestId, pending.get(requestId))
        expect(decide).toHaveBeenCalledTimes(1)
        expect(sdkSend).toHaveBeenCalledTimes(1)
        expect(received).toHaveLength(outcome === 'after receipt' ? 1 : 0)
      } else if (outcome !== 'pending') {
        handleWebSocket.message(desktop, JSON.stringify({
          type: 'permission_response', requestId, allowed: true,
          ...(question && {
            updatedInput: { ...input, answers: { 'Which?': 'blue' } }, attachmentAttemptId: 'desktop-image',
            attachments: [{ type: 'image', name: 'blue.png', data: 'data:image/png;base64,YQ==' }],
          }),
        }))
        await flushMicrotasks()
        expect(prepare).toHaveBeenCalledTimes(question ? 1 : 0)
        expect(sdkSend).toHaveBeenCalledTimes(uncertain || dropped ? 1 : 0)
        if (dropped) {
          expect(frames(desktop).some(frame => frame.type === 'permission_resolved')).toBe(false)
          expect(frames(desktop).at(-1)).toMatchObject({
            type: 'error', permissionType: 'tool', approvalOutcome: 'rejected',
            code: 'PERMISSION_RESPONSE_DROPPED', requestId,
            ...(question && { attachmentAttemptId: 'desktop-image' }),
          })
        }
      }

      // The phone never saw the desktop error. Only open and sync_state can restore the lock.
      phone.start()
      await flushMicrotasks()
      sockets.open(peer)
      wire.onopen?.()
      const replay = frames(peer).filter(frame => frame.type === 'permission_request')
      deliver()
      await flushMicrotasks()
      expect(phone.connection).toBe('ready')
      expect(phone.state.permissions).toMatchObject([{ requestId, toolName }])
      if (worker) {
        expect(replay.map(frame => frame.agentId)).toEqual(['reader@fixture', 'reader@fixture'])
        expect(phone.state.permissions[0]).toMatchObject({ agentId: 'reader@fixture' })
        expect(frames(desktop).filter(frame => frame.type === 'permission_request').at(-1)?.agentId).toBe('reader@fixture')
      }
      const notification = notificationPermissionResponse(phone.state, 'allow', requestId)
      const answer = decisionResponse({ requestId, toolName, input, allowed: true, answers: { 'Which?': 'red' } })
      const sent = phone.send(answer)
      expect(phone.send(answer)).toBe(false)
      await flushMicrotasks()
      deliver()

      // An SDK deduplication guard alone would hide an extra mobile frame.
      expect(decisions).toHaveLength(uncertain ? 0 : 1)
      expect(sent).toBe(!uncertain)
      expect(notification).toEqual(question || uncertain ? null : answer)
      expect(replay.map(frame => !!frame.submitting)).toEqual([uncertain, uncertain])
      expect(sdkSend).toHaveBeenCalledTimes(dropped ? 2 : 1)
      if (dropped && question && !automatic) {
        expect(replay.map(frame => frame.rejectedAttachmentAttemptId)).toEqual(['desktop-image', 'desktop-image'])
      }
      expect(received).toHaveLength(outcome === 'before receipt' ? 0 : 1)
      if (question && received.length) {
        expect(received[0]).toMatchObject({
          updatedInput: { answers: { 'Which?': uncertain ? 'blue' : 'red' } },
          ...(uncertain && !automatic && { contentBlocks: [image] }),
        })
      }
      if (automatic) {
        const live = frames(desktop).filter(frame => frame.type === 'permission_request').at(-1)
        expect(live?.autoAnswerDeadline).toBeNull()
        expect(!!live?.submitting).toBe(uncertain)
        expect(replay.map(frame => frame.autoAnswerDeadline)).toEqual([null, null])
      } else if (outcome !== 'pending') {
        expect(frames(desktop).find(frame => frame.type === 'error')).toMatchObject({
          requestId, permissionType: 'tool', approvalOutcome: uncertain ? 'uncertain' : 'rejected',
        })
      }
      if (uncertain) {
        expect(phone.state.permissions).toMatchObject([{ requestId, submitting: true }])
        // A stale client can still try to answer without checking the flag.
        const respond = spyOn(conversationService, 'respondToPermission')
        handleWebSocket.message(desktop, JSON.stringify(answer))
        expect(respond).not.toHaveBeenCalled()
        if (question) expect(phone.send({ type: 'ask_user_question_activity', requestId })).toBe(false)
      } else {
        expect(phone.state.permissions).toEqual([])
        expect(frames(desktop).at(-1)).toMatchObject({ type: 'permission_resolved', requestId, allowed: true })
      }

      // A resolved phone card can hide a stale request until the next sync.
      sockets.message(peer, JSON.stringify({ type: 'sync_state' }))
      const snapshot = frames(peer).find(frame => frame.type === 'permission_requests_snapshot')
      expect(snapshot?.toolRequestIds).toEqual(uncertain ? [requestId] : [])
      deliver()
      if (uncertain) {
        const rewind = () => withSessionRewind(sessionId, undefined, async () => true)
        await expect(rewind()).rejects.toThrow('The session is active')
        const terminal = outcome === 'before receipt'
          ? { type: 'control_cancel_request', request_id: requestId }
          : { type: 'control_response', response: { request_id: requestId, response: { behavior: 'allow' } } }
        conversationService.handleSdkPayload(ownerId, JSON.stringify(terminal))
        await expect(rewind()).resolves.toBe(true)
        conversationService.handleSdkPayload(ownerId, JSON.stringify({
          type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', tool_name: toolName, input },
        }))
        deliver()
        expect(phone.state.permissions).toEqual([])
        expect(phone.send(answer)).toBe(false)
        expect(decisions).toEqual([])
        expect(sdkSend).toHaveBeenCalledTimes(1)
      }
    } finally {
      // ApprovalHandoff keeps unresolved requests across page disposal.
      try {
        pending.clear()
        sockets.message(peer, JSON.stringify({ type: 'sync_state' }))
        deliver()
      } finally {
        phone.dispose()
        if (worker) sessions.delete(ownerId)
        sessions.delete(sessionId)
      }
    }
  })

  it('a turn that finishes while the phone is away is replayed once on return, without reopening the session', async () => {
    const sessionId = `resume-${crypto.randomUUID()}`
    const callbacks = withOutput()
    const stopSession = spyOn(conversationService, 'stopSession').mockImplementation(() => {})
    __setDisconnectGraceMsForTests(1)
    const sockets = createResumableSocketHandler(handleWebSocket, { epoch: 'test-epoch' })
    const first = makeClientSocket(sessionId)
    Object.assign(first.data, { resume: { streamId: STREAM, ack: 0 } })
    sockets.open(first)
    await flushMicrotasks()
    const seen = frames(first).filter(frame => typeof frame.seq === 'number').length
    sockets.close(first, 1006, '')
    expect(getActiveSessionIds()).toContain(sessionId)
    for (const callback of [...callbacks]) {
      callback({ type: 'result', subtype: 'success', result: 'done', usage: { input_tokens: 1, output_tokens: 1 } })
    }
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(stopSession).not.toHaveBeenCalled()

    const second = makeClientSocket(sessionId)
    Object.assign(second.data, { resume: { streamId: STREAM, ack: seen, epoch: 'test-epoch' } })
    sockets.open(second)
    const replayed = frames(second)
    expect(replayed[0]).toMatchObject({ type: 'stream_attached', resumed: true, next: seen + 1 })
    expect(replayed.filter(frame => frame.type === 'message_complete')).toHaveLength(1)
    // The handler was not reopened: no second `connected` or permission snapshot.
    expect(replayed.some(frame => frame.type === 'connected')).toBe(false)
    expect(replayed.slice(1).every(frame => typeof frame.seq === 'number' && frame.seq > seen)).toBe(true)
  })

  it('a resume the server cannot honor is refused without opening a session connection', async () => {
    const sessionId = `refused-${crypto.randomUUID()}`
    withOutput()
    const sockets = createResumableSocketHandler(handleWebSocket, { epoch: 'test-epoch' })
    const ws = makeClientSocket(sessionId)
    Object.assign(ws.data, { resume: { streamId: STREAM, ack: 3, epoch: 'test-epoch' } })
    sockets.open(ws)
    await flushMicrotasks()
    expect(frames(ws)).toEqual([{ type: 'stream_attached', v: 1, stream: STREAM, epoch: 'test-epoch', resumed: false, reason: 'expired', cack: 0, next: 1, last: 0 }])
    expect(ws.close).toHaveBeenCalledWith(4001, 'Stream not resumable')
    expect(getActiveSessionIds()).not.toContain(sessionId)
    sockets.close(ws, 4001, 'Stream not resumable')
    expect(getActiveSessionIds()).not.toContain(sessionId)
  })

  it('a socket that does not ask for a stream behaves exactly as before', async () => {
    const sessionId = `legacy-${crypto.randomUUID()}`
    withOutput()
    const sockets = createResumableSocketHandler(handleWebSocket, { epoch: 'test-epoch' })
    const plain = makeClientSocket(sessionId)
    const direct = makeClientSocket(`${sessionId}-direct`)
    sockets.open(plain)
    handleWebSocket.open(direct)
    await flushMicrotasks()
    const strip = (ws: { sent: string[] }) => ws.sent.map(text => text.replaceAll(`${sessionId}-direct`, sessionId))
    expect(plain.sent).toEqual(strip(direct))
    expect(plain.sent.some(text => text.includes('"seq"'))).toBe(false)
    sockets.close(plain, 1006, '')
    expect(getActiveSessionIds()).not.toContain(sessionId)
  })
})

describe('Antigravity deferred configuration lifecycle', () => {
  function makeOwner(options: { fail?: boolean; nativeSessionId?: string } = {}) {
    const configuration = {
      revision: '1',
      model: { current: 'small', options: [{ value: 'small', name: 'Small' }, { value: 'large', name: 'Large' }] },
      permissionModes: ['default'],
    } satisfies RuntimeConfiguration
    const owner = {
      nativeSessionId: options.nativeSessionId ?? 'native-session',
      accountFingerprint: 'a'.repeat(64),
      modelId: 'small',
      capabilities: dshBaselineCapabilities(),
      snapshot: { runId: 'run', seq: 1, configuration },
      send() { throw new Error('Unexpected send during configuration') },
      onEngineTurn: () => () => {},
      async respondApproval() { throw new Error('Unexpected approval during configuration') },
      async updateQueue() { throw new Error('Unexpected queue update during configuration') },
      async interrupt() { return { status: 'not-running', forcedTerminate: false } },
      async close() {},
    } satisfies RuntimeSession
    const setConfig = mock(async (key: string, value: string) => {
      if (options.fail) throw new Error('configuration write failed')
      if (key === 'model') {
        owner.modelId = value
        owner.snapshot.configuration.model!.current = value
      }
      owner.snapshot.configuration.revision = `${Number(owner.snapshot.configuration.revision) + 1}`
    })
    return { owner: Object.assign(owner, { setConfig }), setConfig }
  }

  function makeHost(sessionId: string, owner: RuntimeSession) {
    let current: RuntimeSession | undefined = owner
    const host: RuntimeHost = {
      ...createRuntimeHost(),
      hasSession: (id: string) => id === sessionId && current !== undefined,
      driverOf: (id: string) => id === sessionId && current ? 'antigravity-acp' : undefined,
      getSession: (id: string) => {
        if (id !== sessionId || !current) throw new Error('missing fixture session')
        return current
      },
      pendingApprovals: () => [],
    }
    return {
      host,
      replace(next: RuntimeSession) { current = next },
    }
  }

  function installSessionFixture(sessionId: string, nativeSessionId = 'native-session') {
    const launchInfo = {
      filePath: '/tmp/antigravity-deferred.jsonl', projectDir: '/tmp', workDir: '/tmp',
      transcriptMessageCount: 1, customTitle: null,
      executionBinding: {
        schemaVersion: 1 as const, driverId: 'antigravity-acp' as const, engineId: 'antigravity' as const,
        installationId: 'fixture-installation', nativeSessionId, cwd: '/tmp',
        accountFingerprint: 'a'.repeat(64),
      },
    }
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(launchInfo)
    spyOn(sessionService, 'appendSessionMetadata').mockImplementation(async (_id, metadata) => {
      Object.assign(launchInfo, metadata)
    })
    const ws = makeClientSocket(sessionId)
    return { launchInfo, ws }
  }

  afterEach(() => {
    __resetWebSocketHandlerStateForTests()
    mock.restore()
  })

  it('re-resolves the current owner after a deferred flush waits behind another transition', async () => {
    const sessionId = `agy-owner-replacement-${crypto.randomUUID()}`
    const first = makeOwner()
    const second = makeOwner()
    const { host, replace } = makeHost(sessionId, first.owner)
    const { ws } = installSessionFixture(sessionId)
    Object.assign(ws.data, { localRuntimeControl: true, runtimeHost: host })

    __markActiveTurnForTests(sessionId, host)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'set_antigravity_config', key: 'model', value: 'large', revision: '1',
    }))
    await __enqueueRuntimeTransitionForTests(sessionId, Promise.resolve())

    const barrier = deferred()
    void __enqueueRuntimeTransitionForTests(sessionId, barrier.promise)
    replace(second.owner)
    __settleActiveTurnForTests(sessionId, { type: 'result' }, true)
    barrier.resolve()
    await __enqueueRuntimeTransitionForTests(sessionId, Promise.resolve())

    expect(first.setConfig).not.toHaveBeenCalled()
    expect(second.setConfig).toHaveBeenCalledWith('model', 'large')
  })

  it('keeps deferred configuration after a failed flush and retries on a later owner', async () => {
    const sessionId = `agy-deferred-retry-${crypto.randomUUID()}`
    const failed = makeOwner({ fail: true })
    const recovered = makeOwner()
    const { host, replace } = makeHost(sessionId, failed.owner)
    const { ws } = installSessionFixture(sessionId)
    Object.assign(ws.data, { localRuntimeControl: true, runtimeHost: host })

    __markActiveTurnForTests(sessionId, host)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'set_antigravity_config', key: 'model', value: 'large', revision: '1',
    }))
    await __enqueueRuntimeTransitionForTests(sessionId, Promise.resolve())
    __settleActiveTurnForTests(sessionId, { type: 'result' }, true)
    await __enqueueRuntimeTransitionForTests(sessionId, Promise.resolve())

    expect(failed.setConfig).toHaveBeenCalledWith('model', 'large')
    expect(recovered.setConfig).not.toHaveBeenCalled()

    replace(recovered.owner)
    __flushAntigravityConfigForTests(host, sessionId)
    await __enqueueRuntimeTransitionForTests(sessionId, Promise.resolve())

    expect(recovered.setConfig).toHaveBeenCalledWith('model', 'large')
    expect(sessionService.appendSessionMetadata).toHaveBeenCalledTimes(1)
  })

  it('does not let a stale flush from a deleted session affect a reused session ID', async () => {
    const sessionId = `agy-session-reuse-${crypto.randomUUID()}`
    const oldOwner = makeOwner()
    const newOwner = makeOwner()
    const { host, replace } = makeHost(sessionId, oldOwner.owner)
    const { ws } = installSessionFixture(sessionId)
    Object.assign(ws.data, { localRuntimeControl: true, runtimeHost: host })

    __markActiveTurnForTests(sessionId, host)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'set_antigravity_config', key: 'model', value: 'large', revision: '1',
    }))
    await __enqueueRuntimeTransitionForTests(sessionId, Promise.resolve())
    const barrier = deferred()
    void __enqueueRuntimeTransitionForTests(sessionId, barrier.promise)
    __settleActiveTurnForTests(sessionId, { type: 'result' }, true)
    closeSessionConnection(sessionId, 'session deleted')

    replace(newOwner.owner)
    __markActiveTurnForTests(sessionId, host)
    handleWebSocket.message(ws, JSON.stringify({
      type: 'set_antigravity_config', key: 'model', value: 'large', revision: '1',
    }))
    await __enqueueRuntimeTransitionForTests(sessionId, Promise.resolve())
    __settleActiveTurnForTests(sessionId, { type: 'result' }, true)
    await __enqueueRuntimeTransitionForTests(sessionId, Promise.resolve())
    barrier.resolve()
    await flushMicrotasks(30)

    expect(newOwner.setConfig).toHaveBeenCalledTimes(1)
  })
})
