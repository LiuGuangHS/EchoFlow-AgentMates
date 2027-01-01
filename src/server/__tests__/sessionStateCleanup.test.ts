import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createQualityGateSandbox, type QualityGateSandbox } from '../../../scripts/quality-gate/sandbox.js'
import { migrationMaintenance } from '../migrationMaintenance.js'
import { ConversationStartupError, conversationService } from '../services/conversationService.js'
import { echoFlowMainFreeService } from '../services/echoFlowMainFreeService.js'
import { ProviderService } from '../services/providerService.js'
import { SessionService, sessionService, type SessionLaunchInfo } from '../services/sessionService.js'
import { SettingsService } from '../services/settingsService.js'
import * as sideChats from '../services/sideChatRegistry.js'
import * as teamPlanRuntime from '../services/teamPlanRuntime.js'
import {
  __enqueueRuntimeTransitionForTests,
  __markActiveTurnForTests,
  __registerPendingSessionStartupForTests,
  __resetWebSocketHandlerStateForTests,
  __settleActiveTurnForTests,
  closeSessionConnection,
  ensureCliSessionStartedForControl,
  getRuntimeSettings,
  getSessionTurnState,
  handleWebSocket,
  type SessionConnection,
} from '../ws/handler.js'

/**
 * Session-state cleanup completeness.
 *
 * `src/server/ws/handler.ts` keeps ~30 module-level containers of per-session state
 * and one `cleanupSessionRuntimeState` that is supposed to release them. Nothing kept
 * the two in sync: adding a container, or moving one while splitting the file, drops
 * it out of the cleanup path silently, and the result is state that survives session
 * deletion and leaks into the next session under the same id.
 *
 * Every module-level container must therefore be classified here. `cleared` entries
 * are checked against the real cleanup closure; anything else needs a reason that a
 * future reader can evaluate instead of re-deriving.
 */

/**
 * Sources that together own per-session state. `handler.ts` is being split, so the
 * cleanup closure now spans files: `clearAgentRuntimeState` and the six agent/task
 * containers live in `agentTaskState.ts` while `cleanupSessionRuntimeState` still
 * calls it from `handler.ts`. Add a file here when a further cut moves state out.
 */
const SOURCE_PATHS = [
  fileURLToPath(new URL('../ws/handler.ts', import.meta.url)),
  fileURLToPath(new URL('../ws/agentTaskState.ts', import.meta.url)),
  fileURLToPath(new URL('../ws/mobileActivityClock.ts', import.meta.url)),
]
const CLEANUP_ENTRY = 'cleanupSessionRuntimeState'

type Classification =
  /** Released by the cleanup closure. Verified against the source below. */
  | { kind: 'cleared' }
  /** Not per-session state at all. */
  | { kind: 'not-session-state'; reason: string }
  /** Per-session, but released by its own paired lifecycle rather than cleanup. */
  | { kind: 'self-managed'; reason: string }
  /** Per-session and deliberately outlives cleanup. Deleting it would be a bug. */
  | { kind: 'retained'; reason: string }

const CONTAINERS: Record<string, Classification> = {
  activeAgentTasks: { kind: 'cleared' },
  activeBackgroundTaskIds: { kind: 'cleared' },
  activeCliRuns: { kind: 'cleared' },
  cliRunsAwaitingBackgroundTasks: { kind: 'cleared' },
  activeNonAgentTasks: { kind: 'cleared' },
  activeUserTurns: { kind: 'cleared' },
  agentStopRequestedSessions: { kind: 'cleared' },
  nonAgentStopRequestedSessions: { kind: 'cleared' },
  authoritativeStoppedTaskIds: { kind: 'cleared' },
  backgroundTaskCleanupTimers: { kind: 'cleared' },
  cliRuntimeOverrides: { kind: 'cleared' },
  confirmedRuntimeRequests: { kind: 'cleared' },
  deferredCliRuntimeRestarts: { kind: 'cleared' },
  rejectedCliRuntimeConfigs: { kind: 'cleared' },
  approvalTransitions: { kind: 'cleared' },
  deferredPermissionModes: { kind: 'cleared' },
  deferredRuntimeRestarts: { kind: 'cleared' },
  executingInputUuids: { kind: 'cleared' },
  imReplyReceipts: { kind: 'cleared' },
  interruptedSessionChats: { kind: 'cleared' },
  lastResolvedStartupWorkDirs: { kind: 'cleared' },
  legacyAccountWrites: { kind: 'cleared' },
  legacyQueuedSessionChats: { kind: 'cleared' },
  mobileActivityClock: { kind: 'cleared' },
  pendingInterruptedTurnResults: { kind: 'cleared' },
  prewarmIdleTimers: { kind: 'cleared' },
  prewarmPendingSessions: { kind: 'cleared' },
  prewarmedSessions: { kind: 'cleared' },
  rejectedAccountRequests: { kind: 'cleared' },
  rejectedRuntimeConfigs: { kind: 'cleared' },
  runtimeExitStoppedSessions: { kind: 'cleared' },
  runtimeExitFailedSessions: { kind: 'cleared' },
  runtimeOverrides: { kind: 'cleared' },
  runtimeOperations: { kind: 'cleared' },
  strictCollaborationRuntimeSessions: { kind: 'cleared' },
  runtimeTransitionPromises: { kind: 'cleared' },
  sessionDisconnectWatchers: { kind: 'cleared' },
  sessionSlashCommands: { kind: 'cleared' },
  sessionStartupPromises: { kind: 'cleared' },
  startupDeferredDisconnectCleanups: { kind: 'cleared' },
  sessionStopRequested: { kind: 'cleared' },
  sessionStreamStates: { kind: 'cleared' },
  sessionTitleState: { kind: 'cleared' },
  sessionTurnObservers: { kind: 'cleared' },
  taskNotificationPersistence: { kind: 'cleared' },
  terminalSessionChatStates: { kind: 'cleared' },
  engineOutputs: { kind: 'cleared' },
  deferredAntigravity: { kind: 'cleared' },

  activeSessions: {
    kind: 'not-session-state',
    reason: 'The live socket registry itself; entries are removed when a socket closes.',
  },
  clientOutputCallbacks: {
    kind: 'not-session-state',
    reason: 'Keyed by socket, released with the socket rather than with the session.',
  },
  interruptedTurnResultMessages: {
    kind: 'not-session-state',
    reason: 'WeakMap keyed by the CLI message object, so entries die with the message.',
  },
  translatedStreamFrames: {
    kind: 'not-session-state',
    reason: 'Keyed by the parsed frame. The next microtask removes its translation even when SDK diagnostics retain the frame.',
  },
  rejectedAttachments: {
    kind: 'not-session-state',
    reason: 'WeakMap keyed by the pending question input. Replacing the input makes its rejection unreachable even when the session and request IDs repeat.',
  },
  rejectedPlanAttempts: {
    kind: 'not-session-state',
    reason: 'WeakMap keyed by the pending plan input. Replay also checks the request instance, so a replacement plan cannot inherit rejected attempts.',
  },
  resultInputs: {
    kind: 'not-session-state',
    reason: 'WeakMap keyed by the terminal CLI message, which shares ownership across output callbacks.',
  },
  scheduledTurnResults: {
    kind: 'not-session-state',
    reason: 'WeakMap keyed by the terminal CLI message; provenance survives callback ordering and is collected with that message.',
  },
  validPermissionModes: {
    kind: 'not-session-state',
    reason: 'Constant lookup set, never written at runtime, so it has no session lifetime.',
  },

  sessionCleanupTimers: {
    kind: 'self-managed',
    reason: 'Timer registry: every scheduling site clears its own entry when the timer fires or is cancelled.',
  },
  sessionRewinds: {
    kind: 'self-managed',
    reason: 'withSessionRewind reserves the session until its finally block, including while the old CLI is cleaned up.',
  },
  sessionClearInProgress: {
    kind: 'self-managed',
    reason: 'Re-entrancy guard added and removed around one awaited block.',
  },
  sessionStartupRuntimeVersions: {
    kind: 'self-managed',
    reason:
      'Paired with sessionStartupPromises in a finally. A stale entry can outlive a cleanup that races an in-flight startup, but it is unreachable: the only read is gated on sessionStartupPromises, which cleanup does release.',
  },

  runtimeOverrideVersions: {
    kind: 'retained',
    reason:
      'Monotonic staleness guard for runtime overrides. Deleting it on cleanup would reset the counter, so an in-flight result captured before a bump could compare equal against a fresh 0 and be applied as current.',
  },
  sessionTranscriptEpochs: {
    kind: 'retained',
    reason:
      'Monotonic staleness guard for transcript loads (handler.ts checks the epoch after an await). Same reset hazard as runtimeOverrideVersions: a load that snapshotted epoch 0 before a clear bumped it to 1 would compare equal again once the entry is gone, and apply a stale transcript.',
  },
}

const sources = SOURCE_PATHS.map((path) => readFileSync(path, 'utf8'))
const source = sources.join('\n')

function declaredContainers(): string[] {
  return sources
    .flatMap((text) => [
      // Ownership and clock wrappers expose the same delete/clear lifecycle.
      ...text.matchAll(/^(?:export )?const ([a-zA-Z][a-zA-Z0-9]*) = new (?:Map|Set|WeakMap|WeakSet|MobileActivityClock|SessionTurnOwnership)\b/gm),
    ])
    .map((match) => match[1])
    .sort()
}

function functionBody(name: string): string | null {
  // Searched per file: concatenating first would let a slice run past the end of one
  // file into the next, silently widening the closure.
  for (const text of sources) {
    const start = text.search(new RegExp(`^(?:export )?(?:async )?function ${name}\\b`, 'm'))
    if (start === -1) continue
    const end = text.indexOf('\n}', start)
    return end === -1 ? text.slice(start) : text.slice(start, end)
  }
  return null
}

/**
 * Containers released by `cleanupSessionRuntimeState`, following the helpers it calls
 * one level deep. Resolving callees by name keeps the closure accurate when cleanup
 * is refactored into differently named helpers.
 */
function clearedByCleanupClosure(): Set<string> {
  const entry = functionBody(CLEANUP_ENTRY)
  if (!entry) throw new Error(`${CLEANUP_ENTRY} not found in any registered source`)

  const bodies = [entry]
  for (const call of new Set([...entry.matchAll(/^\s{2}([a-zA-Z][a-zA-Z0-9]*)\(/gm)].map((m) => m[1]))) {
    if (call === CLEANUP_ENTRY) continue
    const body = functionBody(call)
    if (body) bodies.push(body)
  }

  const cleared = new Set<string>()
  for (const body of bodies) {
    for (const match of body.matchAll(/\b([a-zA-Z][a-zA-Z0-9]*)\.delete\(/g)) {
      cleared.add(match[1])
    }
  }
  return cleared
}

describe('handler session-state cleanup', () => {
  test('classifies every module-level container in handler.ts', () => {
    const declared = declaredContainers()
    const classified = Object.keys(CONTAINERS).sort()

    // A new container must be classified deliberately. If this fails after adding
    // one, decide whether cleanup should release it — do not just add it as
    // `retained` to make the test pass.
    expect(declared.filter((name) => !(name in CONTAINERS))).toEqual([])
    // A classification left behind after its container is gone is dead weight.
    expect(classified.filter((name) => !declared.includes(name))).toEqual([])
    expect(declared.length).toBeGreaterThan(30)
    // Guards the split itself: the agent/task containers must stay findable after
    // they moved out of handler.ts.
    expect(declared).toContain('activeAgentTasks')
  })

  test('releases every container classified as cleared', () => {
    const cleared = clearedByCleanupClosure()
    const expected = Object.entries(CONTAINERS)
      .filter(([, value]) => value.kind === 'cleared')
      .map(([name]) => name)
      .sort()

    expect(expected.length).toBeGreaterThan(20)
    const missing = expected.filter((name) => !cleared.has(name))
    expect(
      missing,
      `these containers are classified as cleared but ${CLEANUP_ENTRY} no longer releases them`,
    ).toEqual([])
  })

  test('does not release containers that must outlive a session cleanup', () => {
    const cleared = clearedByCleanupClosure()
    const retained = Object.entries(CONTAINERS)
      .filter(([, value]) => value.kind === 'retained')
      .map(([name]) => name)

    // Both retained containers are monotonic staleness counters. Releasing one turns
    // a stale async result into a fresh-looking one, which is a correctness bug and
    // not a leak fix.
    expect(retained.length).toBeGreaterThan(0)
    expect(retained.filter((name) => cleared.has(name))).toEqual([])
  })

  test('documents why anything outside the cleanup closure is safe', () => {
    for (const [name, value] of Object.entries(CONTAINERS)) {
      if (value.kind === 'cleared') continue
      expect(value.reason.length, `${name} needs a reason a reader can evaluate`).toBeGreaterThan(40)
    }
  })

  test('unregisters turn observers from the runtime on cleanup and reset', () => {
    expect(functionBody('clearSessionTurnObserver')).toContain('conversationService.removeOutputCallback(sessionId, callback)')
    expect(functionBody('__resetWebSocketHandlerStateForTests')).toContain('conversationService.removeOutputCallback(sessionId, callback)')
    expect(functionBody('bindSessionTurnObserver')).toContain('sessionTurnObservers.get(sessionId) === callback')
  })

  test('keeps the test-only reset aligned with the cleanup closure', () => {
    // `__resetWebSocketHandlerStateForTests` exists so suites do not leak state into
    // each other. If it drifts from the real cleanup, tests start passing against
    // state that production never actually clears.
    const reset = functionBody('__resetWebSocketHandlerStateForTests')
    expect(reset).not.toBeNull()
    const resetCleared = new Set(
      [...reset!.matchAll(/\b([a-zA-Z][a-zA-Z0-9]*)\.clear\(\)/g)].map((match) => match[1]),
    )
    expect(resetCleared.size).toBeGreaterThan(5)
    // Every container the reset clears must be a real container, not a stale name.
    expect([...resetCleared].filter((name) => !(name in CONTAINERS))).toEqual([])
  })
})

describe('runtime requests during session cleanup', () => {
  const provider = {
    id: 'fixture', name: 'Fixture', presetId: 'custom', apiKey: '', baseUrl: 'http://127.0.0.1:1',
    apiFormat: 'anthropic' as const, runtimeKind: 'anthropic_compatible' as const,
    models: { main: 'first', haiku: 'first', sonnet: 'first', opus: 'first' },
    credentialSource: {
      kind: 'echoflow-main-free' as const, accountId: 'fixture', tokenId: '9', tokenName: 'fixture',
      freeModels: ['first', 'second'],
    },
  }
  let sandbox: QualityGateSandbox
  let sessionId: string
  let info: SessionLaunchInfo
  const previous = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR }

  beforeEach(() => {
    sandbox = createQualityGateSandbox({ label: 'session-cleanup', seedProviders: false })
    process.env.HOME = sandbox.home
    process.env.CLAUDE_CONFIG_DIR = sandbox.configDir
    sessionId = crypto.randomUUID()
    info = {
      filePath: join(sandbox.home, sessionId + '.jsonl'), projectDir: sandbox.home,
      workDir: sandbox.home, transcriptMessageCount: 1, customTitle: null,
    }
    spyOn(sessionService, 'getCustomTitle').mockResolvedValue(null)
    spyOn(sessionService, 'getSessionWorkDir').mockResolvedValue(sandbox.home)
    spyOn(sessionService, 'getSessionLaunchInfo').mockImplementation(async () => ({ ...info }))
    spyOn(sessionService, 'appendSessionMetadata').mockImplementation(async (_id, patch) => { Object.assign(info, patch) })
    spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({
      providers: [provider], activeId: provider.id, providerOrder: [provider.id],
    })
    spyOn(ProviderService.prototype, 'getProvider').mockResolvedValue(provider)
    spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue({})
    spyOn(SettingsService.prototype, 'getPermissionMode').mockResolvedValue('default')
    spyOn(echoFlowMainFreeService, 'canResolveInference').mockResolvedValue(true)
  })

  afterEach(() => {
    __resetWebSocketHandlerStateForTests()
    mock.restore()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    const mutations = sandbox.detectUserStateMutations()
    sandbox.cleanup()
    expect(mutations).toEqual([])
  })

  function client() {
    const frames: Record<string, unknown>[] = []
    const applied = Promise.withResolvers<void>()
    const ws: SessionConnection = {
      data: { sessionId, channel: 'client', connectedAt: Date.now(), sdkToken: null, serverHost: '127.0.0.1', serverPort: 0 },
      send(raw) {
        const frame = JSON.parse(String(raw))
        frames.push(frame)
        if (frame.type === 'runtime_config_applied') applied.resolve()
        return 1
      },
      close() {},
    }
    const select = (runtimeRequestId: string, modelId = 'first') => handleWebSocket.message(ws, JSON.stringify({
      type: 'set_runtime_config', providerId: provider.id, modelId, preserveProvider: true, runtimeRequestId,
    }))
    handleWebSocket.open(ws)
    return { ws, frames, select, applied: applied.promise }
  }

  function gate<T = void>() {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<T>()
    return {
      entered: entered.promise, release: release.resolve,
      pause() {
        entered.resolve()
        return release.promise
      },
    }
  }

  test.each(['disconnect', 'cleanup', 'reset'] as const)('drops a late conflict after %s, even on a reused socket', async end => {
    const first = client()
    Object.assign(info, {
      runtimeProviderId: provider.id, runtimeModelId: 'first', runtimePreserveProvider: true,
      runtimeAccountRevision: 'invalid',
    })
    const { entered, release, pause } = gate<boolean>()
    spyOn(echoFlowMainFreeService, 'canResolveInference').mockImplementationOnce(pause)
    first.select('old')
    await entered
    if (end === 'disconnect') handleWebSocket.close(first.ws, 1000, 'closed')
    else if (end === 'cleanup') closeSessionConnection(sessionId)
    else __resetWebSocketHandlerStateForTests()
    handleWebSocket.open(first.ws)
    release(true)
    await migrationMaintenance.drain()

    first.select('new')
    await migrationMaintenance.drain()
    expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
    expect(first.frames.filter(frame => frame.runtimeRequestId)).toMatchObject([
      { code: 'RUNTIME_CONFIG_INVALID', runtimeRequestId: 'new' },
    ])
    first.select('confirmed')
    await migrationMaintenance.drain()
    expect(first.frames.at(-1)).toMatchObject({ type: 'runtime_config_applied', runtimeRequestId: 'confirmed' })
    expect(sessionService.appendSessionMetadata).toHaveBeenCalledTimes(1)
  })

  test('reopening the same connection while a committed choice is verified only receives a public snapshot', async () => {
    const old = client()
    const { entered, release, pause } = gate<boolean>()
    spyOn(echoFlowMainFreeService, 'canResolveInference').mockResolvedValueOnce(true).mockImplementationOnce(pause)
    old.select('private')
    await entered
    handleWebSocket.close(old.ws, 1000, 'disconnect')
    handleWebSocket.open(old.ws)
    release(true)
    await migrationMaintenance.drain()
    expect(sessionService.appendSessionMetadata).toHaveBeenCalledTimes(1)
    expect(old.frames.filter(frame => frame.type === 'runtime_config_applied')).toEqual([
      { type: 'runtime_config_applied', providerId: provider.id, modelId: 'first', configVersion: 1 },
    ])
  })

  test('a failed session write still blocks admission after the requester disconnects', async () => {
    info.transcriptMessageCount = 0
    const old = client()
    const { entered, release, pause } = gate()
    spyOn(sessionService, 'appendSessionMetadata').mockImplementationOnce(async () => {
      await pause()
      throw new Error('write failed')
    })
    old.select('private')
    await entered
    handleWebSocket.close(old.ws, 1000, 'disconnect')
    const fresh = client()
    release()
    await migrationMaintenance.drain()
    await expect(getRuntimeSettings(sessionId)).rejects.toMatchObject({ code: 'RUNTIME_CONFIG_INVALID' })
    expect([...old.frames, ...fresh.frames].some(frame => frame.runtimeRequestId === 'private')).toBe(false)
    fresh.select('retry')
    await migrationMaintenance.drain()
    expect(fresh.frames.at(-1)).toMatchObject({ type: 'runtime_config_applied', runtimeRequestId: 'retry' })
    expect(sessionService.appendSessionMetadata).toHaveBeenCalledTimes(2)
  })

  test('a late close and further frames from a retired socket cannot replace a new choice', async () => {
    const old = client()
    old.select('old')
    await migrationMaintenance.drain()
    expect(old.frames.at(-1)).toMatchObject({ type: 'runtime_config_applied', runtimeRequestId: 'old' })
    closeSessionConnection(sessionId)
    const fresh = client()
    fresh.select('new', 'second')
    await migrationMaintenance.drain()
    handleWebSocket.close(old.ws, 1000, 'late close')
    old.select('stale')
    await migrationMaintenance.drain()
    expect(info.runtimeModelId).toBe('second')
    expect(sessionService.appendSessionMetadata).toHaveBeenCalledTimes(2)
    expect(fresh.frames.filter(frame => frame.type === 'runtime_config_applied')).toMatchObject([
      { runtimeRequestId: 'new', modelId: 'second' },
    ])
  })

  test('a legacy ownership read cannot start a metadata write after forced cleanup', async () => {
    Object.assign(info, { runtimeProviderId: provider.id, runtimeModelId: 'first' })
    const { entered, release, pause } = gate<SessionLaunchInfo>()
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValueOnce({ ...info }).mockImplementationOnce(pause)
    const old = client()
    await entered
    // The marker can have a successor in the transition queue when cleanup runs.
    old.select('queued')
    closeSessionConnection(sessionId)
    release({ ...info })
    await migrationMaintenance.drain()
    expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
    expect(old.frames.some(frame => frame.type === 'runtime_config_applied')).toBe(false)

    const fresh = client()
    await fresh.applied
    expect(sessionService.appendSessionMetadata).toHaveBeenCalledTimes(1)
    expect(info.runtimeAccountRevision).toMatch(/^[a-f0-9]{64}$/)
  })

  test.each(['disconnect', 'cleanup'] as const)('a side chat model acknowledgement after %s follows the live session', async end => {
    sessionId = 'side-' + sessionId
    Object.assign(info, { runtimeProviderId: provider.id, runtimeModelId: 'first' })
    spyOn(sideChats, 'getSideChat').mockReturnValue({
      sessionId, parentSessionId: 'parent', cliSessionId: crypto.randomUUID(),
      resumePath: '', resumeAt: 'boundary', createdAt: new Date().toISOString(),
      launchInfo: info, started: true, closed: false,
    })
    let modelId = 'first'
    const { entered, release, pause } = gate()
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getSessionRuntimeSelection').mockImplementation(() => ({ providerId: provider.id, modelId }))
    const control = spyOn(conversationService, 'setModel').mockImplementation(async (_id, model) => {
      await pause()
      modelId = model
      return true
    })
    const requester = client()
    await requester.applied
    const peer = client()
    await peer.applied
    requester.select('private', 'second')
    await entered
    if (end === 'disconnect') handleWebSocket.close(requester.ws, 1000, 'closed')
    else closeSessionConnection(sessionId)
    release()
    await migrationMaintenance.drain()
    expect(control).toHaveBeenCalledTimes(1)
    expect(modelId).toBe('second')
    expect([...requester.frames, ...peer.frames].some(frame => frame.runtimeRequestId)).toBe(false)
    const expected = end === 'disconnect' ? 'second' : 'first'
    const snapshot = peer.frames.at(-1)
    if (end === 'disconnect') {
      const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
      handleWebSocket.message(peer.ws, JSON.stringify({ type: 'user_message', content: 'stale input' }))
      await migrationMaintenance.drain()
      expect(send).not.toHaveBeenCalled()
      expect(peer.frames).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID' }))
    }
    expect({ saved: info.runtimeModelId, peer: snapshot?.modelId }).toEqual({ saved: expected, peer: expected })
    expect(snapshot?.type).toBe('runtime_config_applied')
    if (end === 'disconnect') expect(await getRuntimeSettings(sessionId)).toMatchObject({ model: 'second' })
  })

  test.each(['saved', 'default'] as const)('a late %s account read cannot bind a deleted control startup', async source => {
    const { entered, release, pause } = gate()
    if (source === 'saved') {
      const stale = { ...info, runtimeProviderId: provider.id, runtimeModelId: 'first' }
      spyOn(sessionService, 'getSessionLaunchInfo').mockImplementationOnce(async () => {
        await pause()
        return stale
      })
    } else {
      spyOn(ProviderService.prototype, 'getManagedSettings').mockImplementationOnce(async () => {
        await pause()
        return { model: 'first' }
      })
    }
    const start = spyOn(conversationService, 'startSession').mockRejectedValue(
      new ConversationStartupError('session deleted', 'SESSION_DELETED'),
    )
    const pending = ensureCliSessionStartedForControl(sessionId, new URL('http://127.0.0.1/'))
    await entered
    closeSessionConnection(sessionId, 'session deleted')
    Object.assign(info, { runtimeProviderId: provider.id, runtimeModelId: 'second' })
    release()
    await expect(pending).rejects.toMatchObject({ code: 'SESSION_DELETED' })
    expect(await getRuntimeSettings(sessionId)).toMatchObject({ providerId: provider.id, model: 'second' })
    expect(start).not.toHaveBeenCalled()
  })

  function selectBundled(ws: SessionConnection) {
    ws.data.localRuntimeControl = true
    handleWebSocket.message(ws, JSON.stringify({ type: 'set_cli_runtime', cliRuntimeId: 'bundled' }))
  }

  function cliWithoutModelOverride(live: boolean) {
    const ordinary = { ...provider, apiKey: 'fixture', credentialSource: undefined }
    spyOn(ProviderService.prototype, 'listProviders').mockResolvedValue({
      providers: [ordinary], activeId: ordinary.id, providerOrder: [ordinary.id],
    })
    spyOn(ProviderService.prototype, 'getProvider').mockResolvedValue(ordinary)
    spyOn(ProviderService.prototype, 'getManagedSettings').mockResolvedValue({ model: 'first' })
    const running = spyOn(conversationService, 'hasSession').mockReturnValue(live)
    const stop = spyOn(conversationService, 'stopSession').mockImplementation(() => { running.mockReturnValue(false) })
    const start = spyOn(conversationService, 'startSession').mockResolvedValue()
    return { running, stop, start }
  }

  test.each(['before selection', 'during commit'] as const)('sync_state started %s cannot replay a superseded CLI pin', async phase => {
    const { ws, frames } = client()
    info.cliRuntimeId = 'installed'
    const stale = { ...info }
    const read = gate<SessionLaunchInfo>()
    const write = gate()
    if (phase === 'during commit') {
      // The switch already advanced the version, but the saved pin is still old.
      spyOn(sessionService, 'getSessionWorkDir').mockImplementationOnce(async () => {
        await write.pause()
        return info.workDir
      })
      selectBundled(ws)
      await write.entered
    }
    spyOn(sessionService, 'getSessionLaunchInfo').mockImplementationOnce(read.pause)
    handleWebSocket.message(ws, JSON.stringify({ type: 'sync_state' }))
    await read.entered
    if (phase === 'before selection') selectBundled(ws)
    write.release()
    await migrationMaintenance.drain()
    expect(info).toMatchObject({ cliRuntimeId: 'bundled' })
    read.release(stale)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(frames.filter(frame => frame.type === 'cli_runtime_applied')).toEqual([
      { type: 'cli_runtime_applied', cliRuntimeId: 'bundled' },
    ])
  })

  test('a model-only change preserves the saved CLI pin on connect', async () => {
    info.cliRuntimeId = 'installed'
    const stale = { ...info }
    const read = gate<SessionLaunchInfo>()
    spyOn(sessionService, 'getSessionLaunchInfo').mockImplementationOnce(read.pause)
    const { select, frames } = client()
    await read.entered
    select('model')
    await migrationMaintenance.drain()
    expect(frames).toContainEqual(expect.objectContaining({ type: 'runtime_config_applied', configVersion: 1 }))
    read.release(stale)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(frames.filter(frame => frame.type === 'cli_runtime_applied')).toEqual([
      { type: 'cli_runtime_applied', cliRuntimeId: 'installed' },
    ])
  })

  test('a CLI-only switch cannot overwrite a different saved pin after forced cleanup', async () => {
    const storage = new SessionService()
    const created = await storage.createSession(sandbox.home)
    sessionId = created.sessionId
    const { workDir } = created
    await storage.appendSessionMetadata(sessionId, { workDir, cliRuntimeId: 'bundled' })
    spyOn(sessionService, 'getSessionLaunchInfo').mockImplementation(id => storage.getSessionLaunchInfo(id))
    spyOn(sessionService, 'appendSessionMetadata').mockImplementation(storage.appendSessionMetadata.bind(storage))
    const { entered, release, pause } = gate()
    spyOn(sessionService, 'getSessionWorkDir').mockImplementationOnce(async id => {
      const directory = await storage.getSessionWorkDir(id)
      await pause()
      return directory
    })
    selectBundled(client().ws)
    await entered
    closeSessionConnection(sessionId)
    await storage.appendSessionMetadata(sessionId, { workDir, cliRuntimeId: 'installed' })
    release()
    await migrationMaintenance.drain()
    expect((await new SessionService().getSessionLaunchInfo(sessionId))?.cliRuntimeId).toBe('installed')
  })

  test.each([
    'queue', 'launch', 'pending startup', 'restart directory', 'start', 'failed start',
    'commit directory', 'deferred commit', 'write', 'failed write',
  ] as const)('a CLI-only switch paused at %s cannot act on a replacement session', async stage => {
    const old = client()
    const cold = ['commit directory', 'deferred commit', 'write', 'failed write'].includes(stage)
    const { running, start, stop } = cliWithoutModelOverride(!cold)
    const { entered, release, pause } = gate()
    if (stage === 'deferred commit') __markActiveTurnForTests(sessionId)
    if (stage === 'queue') {
      void __enqueueRuntimeTransitionForTests(sessionId, pause())
    } else if (stage === 'launch') {
      const launch = { ...info }
      spyOn(sessionService, 'getSessionLaunchInfo').mockImplementationOnce(async () => {
        await pause()
        return launch
      })
    } else if (stage === 'pending startup') {
      const startup = Promise.withResolvers<void>()
      __registerPendingSessionStartupForTests(sessionId, startup.promise)
      spyOn(conversationService, 'getSessionCliRuntimeId').mockImplementationOnce(() => {
        void pause().then(startup.resolve)
        return undefined
      })
    } else if (stage === 'start' || stage === 'failed start') {
      start.mockImplementationOnce(async () => {
        await pause()
        if (stage === 'failed start') throw new Error('retired start')
      })
    } else if (stage === 'write' || stage === 'failed write') {
      spyOn(sessionService, 'appendSessionMetadata').mockImplementationOnce(async () => {
        await pause()
        if (stage === 'failed write') throw new Error('retired write')
      })
    } else {
      spyOn(sessionService, 'getSessionWorkDir').mockImplementationOnce(async () => {
        await pause()
        return sandbox.home
      })
    }
    selectBundled(old.ws)
    if (stage === 'deferred commit') {
      await migrationMaintenance.drain()
      __settleActiveTurnForTests(sessionId, { type: 'result' })
      handleWebSocket.message(old.ws, JSON.stringify({ type: 'user_message', content: 'pending' }))
    }
    await entered
    closeSessionConnection(sessionId)
    running.mockReturnValue(false)
    delete info.cliRuntimeId
    const fresh = client()
    // Reuse both IDs. The replacement must be able to finish ahead of its predecessor.
    selectBundled(fresh.ws)
    await __enqueueRuntimeTransitionForTests(sessionId, Promise.resolve())
    const applied = { type: 'cli_runtime_applied', cliRuntimeId: 'bundled' }
    expect(fresh.frames).toContainEqual(applied)
    running.mockReturnValue(true)
    release()
    await migrationMaintenance.drain()

    const started = stage === 'start' || stage === 'failed start'
    expect(stop).toHaveBeenCalledTimes(started ? 1 : 0)
    expect(start).toHaveBeenCalledTimes(started ? 1 : 0)
    expect(sessionService.appendSessionMetadata).toHaveBeenCalledTimes(stage === 'write' || stage === 'failed write' ? 2 : 1)
    expect(fresh.frames.filter(frame => frame.type === 'cli_runtime_applied')).toEqual([applied])
    if (stage === 'failed start' || stage === 'failed write') {
      const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
      handleWebSocket.message(fresh.ws, JSON.stringify({ type: 'user_message', content: 'fresh input' }))
      await migrationMaintenance.drain()
      expect({
        errors: fresh.frames.filter(frame => frame.type === 'error').map(frame => frame.code),
        sent: send.mock.calls.map(call => call[1]),
      }).toEqual({ errors: [], sent: ['fresh input'] })
    }
    expect([...old.frames, ...fresh.frames].some(frame => frame.type === 'error')).toBe(false)
  })

  test.each(['startup', 'deferral'] as const)('a CLI-only switch in %s finishes once after a normal disconnect', async stage => {
    const old = client()
    const peer = client()
    const { running, start, stop } = cliWithoutModelOverride(true)
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    const { entered, release, pause } = gate()
    start.mockImplementationOnce(async () => {
      await pause()
      running.mockReturnValue(true)
    })
    if (stage === 'deferral') __markActiveTurnForTests(sessionId)
    selectBundled(old.ws)
    if (stage === 'deferral') await migrationMaintenance.drain()
    else await entered
    handleWebSocket.close(old.ws, 1000, 'closed')
    if (stage === 'deferral') {
      expect(start).not.toHaveBeenCalled()
      __settleActiveTurnForTests(sessionId, { type: 'result' })
      handleWebSocket.message(peer.ws, JSON.stringify({ type: 'user_message', content: 'next input' }))
      await entered
    }
    release()
    await migrationMaintenance.drain()
    expect(send.mock.calls.map(call => call[1])).toEqual(stage === 'deferral' ? ['next input'] : [])
    expect(start).toHaveBeenCalledTimes(1)
    expect(stop).toHaveBeenCalledTimes(1)
    expect(sessionService.appendSessionMetadata).toHaveBeenCalledTimes(1)
    expect(peer.frames.filter(frame => frame.type === 'cli_runtime_applied')).toEqual([
      { type: 'cli_runtime_applied', cliRuntimeId: 'bundled' },
    ])
  })

  test('a retired CLI-only restart cannot report a failed switch after its account read', async () => {
    const old = client()
    old.ws.data.localRuntimeControl = true
    const { entered, release, pause } = gate<SessionLaunchInfo>()
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    const start = spyOn(conversationService, 'startSession').mockResolvedValue()
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValueOnce({ ...info }).mockImplementationOnce(pause)
    handleWebSocket.message(old.ws, JSON.stringify({ type: 'set_cli_runtime', cliRuntimeId: 'bundled' }))
    await entered
    closeSessionConnection(sessionId)
    release({ ...info, runtimeProviderId: provider.id, runtimeModelId: 'first' })
    await migrationMaintenance.drain()
    expect(start).not.toHaveBeenCalled()
    expect(old.frames.some(frame => frame.type === 'error')).toBe(false)
  })

  test('a restart reading old launch metadata cannot restore a cleared account override', async () => {
    const old = client()
    const running = spyOn(conversationService, 'hasSession').mockReturnValue(true)
    const start = spyOn(conversationService, 'startSession').mockResolvedValue()
    const { entered, release, pause } = gate<SessionLaunchInfo>()
    spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValueOnce({ ...info }).mockImplementationOnce(pause)
    old.select('old')
    await entered
    const stale = { ...info }
    closeSessionConnection(sessionId)
    running.mockReturnValue(false)
    info.runtimeModelId = 'second'
    release(stale)
    await migrationMaintenance.drain()
    expect(start).not.toHaveBeenCalled()
    expect(await getRuntimeSettings(sessionId)).toMatchObject({ providerId: provider.id, model: 'second' })
  })

  test.each(['read', 'write', 'confirmation', 'restart'] as const)('a late %s cannot affect a replacement session', async stage => {
    const old = client()
    const { entered, release, pause } = gate()
    if (stage === 'write') {
      spyOn(sessionService, 'appendSessionMetadata').mockImplementationOnce(async () => {
        await pause()
        throw new Error('retired write failed')
      })
    } else if (stage === 'read') {
      spyOn(sessionService, 'getSessionWorkDir').mockImplementationOnce(async () => {
        await pause()
        return sandbox.home
      })
    } else if (stage === 'restart') {
      const running = spyOn(conversationService, 'hasSession').mockReturnValue(true)
      spyOn(conversationService, 'startSession').mockImplementation(async () => {
        running.mockReturnValue(false)
        await pause()
      })
    } else {
      spyOn(echoFlowMainFreeService, 'canResolveInference').mockResolvedValueOnce(true).mockImplementationOnce(async () => {
        await pause()
        return true
      })
    }
    old.select('old')
    await entered
    closeSessionConnection(sessionId)
    const fresh = client()
    fresh.select('new', 'second')
    await fresh.applied
    release()
    await migrationMaintenance.drain()
    const writes = stage === 'read' ? 1 : 2
    expect(sessionService.appendSessionMetadata).toHaveBeenCalledTimes(writes)
    expect(info.runtimeModelId).toBe('second')
    expect(fresh.frames.filter(frame => frame.type === 'runtime_config_applied')).toMatchObject([
      { runtimeRequestId: 'new', modelId: 'second' },
    ])
    // A stale failure must not poison the session-wide admission gate.
    fresh.select('repeat', 'second')
    await migrationMaintenance.drain()
    expect(fresh.frames.at(-1)).toMatchObject({ type: 'runtime_config_applied', runtimeRequestId: 'repeat' })
    expect(sessionService.appendSessionMetadata).toHaveBeenCalledTimes(writes)
    expect(old.frames.some(frame => frame.runtimeRequestId)).toBe(false)
  })

  test('an unnumbered body waiting for a disconnected choice cannot use the previous CLI', async () => {
    const old = client()
    spyOn(conversationService, 'hasSession').mockReturnValue(true)
    spyOn(conversationService, 'getSessionRuntimeSelection').mockReturnValue({ providerId: null, modelId: 'existing' })
    spyOn(conversationService, 'startSession').mockResolvedValue()
    const send = spyOn(conversationService, 'sendMessage').mockResolvedValue(true)
    const { entered, release, pause } = gate<boolean>()
    spyOn(echoFlowMainFreeService, 'canResolveInference').mockImplementationOnce(pause)
    handleWebSocket.message(old.ws, JSON.stringify({
      type: 'set_runtime_config', providerId: provider.id, modelId: 'first',
    }))
    await entered
    handleWebSocket.message(old.ws, JSON.stringify({ type: 'user_message', content: 'queued' }))
    handleWebSocket.close(old.ws, 1000, 'disconnect')
    release(true)
    await migrationMaintenance.drain()

    expect(send).not.toHaveBeenCalled()
    expect(sessionService.appendSessionMetadata).not.toHaveBeenCalled()
    expect(getSessionTurnState(sessionId)).toBe('idle')
  })

  test('a transcript clear preserves the live account choice, a new socket needs its own receipt', async () => {
    const cleared = spyOn(sessionService, 'clearSessionTranscript').mockResolvedValue(undefined)
    spyOn(teamPlanRuntime, 'endTeamsForParent').mockResolvedValue(undefined)
    const old = client()
    old.select('owned')
    await migrationMaintenance.drain()
    const clear = (ws: SessionConnection, runtimeRequestId?: string) =>
      handleWebSocket.message(ws, JSON.stringify({ type: 'user_message', content: '/clear', runtimeRequestId }))
    clear(old.ws, 'owned')
    await migrationMaintenance.drain()
    clear(old.ws, 'owned')
    await migrationMaintenance.drain()
    expect(cleared).toHaveBeenCalledTimes(2)

    handleWebSocket.close(old.ws, 1000, 'disconnect')
    const fresh = client()
    await fresh.applied
    clear(old.ws)
    clear(fresh.ws, 'owned')
    await migrationMaintenance.drain()
    expect(cleared).toHaveBeenCalledTimes(2)
    expect(fresh.frames).toContainEqual(expect.objectContaining({ code: 'RUNTIME_CONFIG_INVALID', runtimeRequestId: 'owned' }))
  })

  test('a reconnect shares the pending legacy write but receives no private receipt', async () => {
    Object.assign(info, { runtimeProviderId: provider.id, runtimeModelId: 'first' })
    const { entered, release, pause } = gate()
    spyOn(sessionService, 'appendSessionMetadata').mockImplementationOnce(async (_id, patch) => {
      await pause()
      Object.assign(info, patch)
    })
    const old = client()
    await entered
    handleWebSocket.close(old.ws, 1000, 'disconnect')
    const fresh = client()
    release()
    await fresh.applied
    await migrationMaintenance.drain()
    expect(sessionService.appendSessionMetadata).toHaveBeenCalledTimes(1)
    expect(old.frames.some(frame => frame.type === 'runtime_config_applied')).toBe(false)
    expect(fresh.frames.filter(frame => frame.type === 'runtime_config_applied')).toEqual([
      { type: 'runtime_config_applied', providerId: provider.id, modelId: 'first', configVersion: 0 },
    ])
  })
})
