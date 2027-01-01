import { join } from 'node:path'
import { realpath } from 'node:fs/promises'
import type { SessionRuntimeSelection } from '../../shared/sessionDelegation.js'
import { delegationWorktrees, requireDelegationWorktree } from './sessionDelegationWorktrees.js'
import { getEchoFlowConfigDir, getEchoFlowInternalDir } from '../../utils/echoFlowConfigRoot.js'
import { getSessionRetentionDisabledEpoch } from '../../utils/settings/settingsCache.js'
import { listLeadTeamMemberIdentities } from '../../utils/swarm/teamHelpers.js'
import { sessionService } from './sessionService.js'
import { isSideChatId } from './sideChatRegistry.js'
import { SearchService } from './searchService.js'
import { SettingsService } from './settingsService.js'
import { conversationService, ControlRequestOutcomeUnknownError } from './conversationService.js'
import { computerUseApprovalService } from './computerUseApprovalService.js'
import { getRepositoryContext } from './repositoryLaunchService.js'
import { SessionCollaborationService } from './sessionCollaborationService.js'
import { registerSessionTurnAdmissionGuard, observeSessionTurns, type SessionTurnEvent } from './sessionTurnEvents.js'
import { getSessionTurnState, isSessionTurnStopped, listLiveSessionActivity, stopSessionTurn, submitSessionTurn, sendToSession } from '../ws/handler.js'
import { listSessionModels, resolveSessionRuntime, validateSessionRuntime, type SessionRuntimeInput } from './sessionModelCatalog.js'
import { matchesDelegationUserInstruction } from './sessionDelegationEvidence.js'
import { applyCollaborationRuntime, stopCollaborationRuntime, getCollaborationRuntime } from '../ws/handler.js'
import { ApiError } from '../middleware/errorHandler.js'
import { powerActivityClock } from './powerActivityClock.js'
import { migrationMaintenance } from '../migrationMaintenance.js'
import { bindMobileTerminalWrites } from './mobileSessionActivity.js'

/** Explicit choices do not depend on a parent provider that may have been removed. */
export async function resolveCollaborationRuntime(callerSessionId: string, input: SessionRuntimeInput) {
  const inherited = !input.runtime && input.model === undefined && input.providerId === undefined
  return resolveSessionRuntime(input, inherited ? await getCollaborationRuntime(callerSessionId) : { providerId: null, modelId: '' })
}

const searchService = new SearchService()
const settingsService = new SettingsService()

async function prepareSession(sessionId: string, workDir: string, customTitle: string, selection: SessionRuntimeSelection, permissionMode?: string) {
  await sessionService.appendSessionMetadata(sessionId, {
    workDir, customTitle, ...(permissionMode && { permissionMode }), runtimeProviderId: selection.providerId,
    runtimeModelId: selection.modelId, effortLevel: selection.effortLevel, openAIFastMode: selection.openAIFastMode ?? false,
  })
}

async function worktrees(callerSessionId: string, selected?: string, proposedDir?: string) {
  const source = conversationService.getSessionWorkDir(callerSessionId) || await sessionService.getSessionWorkDir(callerSessionId)
  if (!source) throw ApiError.notFound('Source session working directory not found')
  const active = new Set([...conversationService.getActiveSessions(), ...listLiveSessionActivity({ includeTeamWorkers: true }).map(item => item.id)])
  const occupied = await Promise.all([...active].map(async id => {
    const directory = conversationService.getSessionWorkDir(id) || await sessionService.getSessionWorkDir(id)
    if (!directory) throw ApiError.conflict('Cannot verify active session directories')
    return realpath(directory).catch(() => directory)
  }))
  return delegationWorktrees(source, occupied, selected, proposedDir)
}

let endpoint = { serverHost: '127.0.0.1', serverPort: 0 }
type CollaborationOwner = { root: string; service: SessionCollaborationService; ready?: Promise<void>; loaded: boolean; recovery?: Promise<void>; recovering: boolean }
let current: CollaborationOwner | undefined
let unsubscribe: (() => void) | undefined
let pendingTurnEvents = 0

export function getSessionRetentionState() {
  const enabled = sessionService.shouldPersistSession()
  return { enabled, disabledEpoch: getSessionRetentionDisabledEpoch() }
}

function captureResultRetention() {
  const start = getSessionRetentionState()
  if (!start.enabled) return () => false
  const owner = current
  const root = getEchoFlowConfigDir()
  return () => {
    if (current !== owner || getEchoFlowConfigDir() !== root) return false
    const now = getSessionRetentionState()
    return now.enabled && now.disabledEpoch === start.disabledEpoch
  }
}

function eventRetention(event: SessionTurnEvent) {
  if (event.type === 'user-input' || event.type === 'input-committed' ||
      (event.type === 'output' && (isRootResult(event.message) || event.message.request?.subtype === 'can_use_tool'))) {
    return captureResultRetention()
  }
}

/** Startup reads persisted decisions; polling never recovers or dispatches work. */
export function hasSessionCollaborationPowerActivity(): boolean {
  return pendingTurnEvents > 0 || (!!current && (!current.loaded || current.recovering
    || (current.recovery ? current.service.hasPendingPowerWork() : current.service.hasPendingPowerDecisions(true))))
}

export function configureSessionCollaborationHost(serverHost: string, serverPort: number): () => void {
  endpoint = { serverHost, serverPort }
  unsubscribe?.()
  // A scheduled task may finish before the first renderer/session access.
  // Read persisted decisions now, including in migration validation mode.
  void loadOwner(getSessionCollaborationOwner()).catch(error => console.error('[SessionCollaboration] State load failed', error))
  let eventTail: Promise<void> = Promise.resolve()
  const terminalWrites = new Map<string, Promise<void>>()
  const unbind = bindMobileTerminalWrites(terminalWrites)
  const removeGuard = registerSessionTurnAdmissionGuard(async (sessionId, canAdmit) => {
    if (isSideChatId(sessionId)) return { release: async () => {} }
    const owner = getSessionCollaborationOwner()
    const retention = captureResultRetention()
    // Previously emitted lifecycle events belong before this new reservation.
    await eventTail
    assertCurrentOwner(owner)
    return (await getSessionCollaborationService()).admitUserTurn(sessionId, canAdmit, retention)
  }, async sessionId => {
    if (isSideChatId(sessionId)) return true
    await eventTail
    return (await getSessionCollaborationService()).hasWorkerCapacity(sessionId)
  })
  let disposed = false
  const removeObserver = observeSessionTurns(event => {
    if (isSideChatId(event.sessionId)) return
    // Queued events belong to the root and policy active at emission.
    const owner = getSessionCollaborationOwner()
    const retention = eventRetention(event)
    pendingTurnEvents += 1
    const settled = eventTail.then(async () => {
      if (disposed || current !== owner || owner.root !== getEchoFlowConfigDir()) return
      await handleSessionCollaborationEvent(await getSessionCollaborationService(), event, retention)
    }).catch(error => console.error('[SessionCollaboration] Event failed', error)).finally(() => {
      if (terminalWrites.get(event.sessionId) === settled) terminalWrites.delete(event.sessionId)
      pendingTurnEvents -= 1
      if (pendingTurnEvents === 0) powerActivityClock.changed()
    })
    eventTail = settled
    if (event.type === 'stopped' || event.type === 'deleted' ||
        (event.type === 'output' && isRootResult(event.message))) {
      terminalWrites.set(event.sessionId, settled)
    }
  })
  unsubscribe = removeObserver
  return () => {
    disposed = true
    removeGuard()
    removeObserver()
    unbind()
    if (unsubscribe === removeObserver) { unsubscribe = undefined; current = undefined }
  }
}

function getSessionCollaborationOwner(): CollaborationOwner {
  // Legacy adoption belongs to the startup transaction, never to a writer.
  const root = getEchoFlowConfigDir()
  if (!current || current.root !== root) {
    const service = new SessionCollaborationService({
      statePath: join(getEchoFlowInternalDir(root), 'session-collaboration', 'state.json'),
      assertCurrentOwner: () => assertCurrentOwner(owner),
      models: {
        list: listSessionModels,
        parentRuntime: getCollaborationRuntime,
        resolve: resolveCollaborationRuntime,
        validate: validateSessionRuntime,
      },
      sessions: {
        captureResultRetention,
        async verifyUserInstruction(sessionId, evidence) {
          const page = await sessionService.getSessionHistoryPage(sessionId, { limit: 100, projectContext: false })
          return matchesDelegationUserInstruction(page.messages, evidence)
        },
        async list({ query, limit, offset, signal, allowedIds }) {
          const needle = query?.trim() ?? ''
          // Metadata ranking and the body lookup are both synchronous SQLite.
          // Whichever is still pending once this elapses is skipped so the
          // picker cannot hold the process while other requests wait.
          const deadlineMs = Date.now() + 300
          if (allowedIds) return sessionService.searchSessionMetadata(needle, { allowedIds, limit, signal, deadlineMs })
          const metadata = await sessionService.searchSessionMetadata(needle, { limit, offset, signal, deadlineMs })
          signal?.throwIfAborted()
          // A full metadata page already answers the picker. Do not wait for
          // full-text matches (or canonical transcript validation) to display it.
          if (!needle) return metadata
          if (metadata.truncated || metadata.sessions.length === limit || Date.now() > deadlineMs) {
            return { ...metadata, truncated: true, totalIsLowerBound: true }
          }
          const content = await searchService.searchSessionSuggestions(needle, { limit: 100, signal, deadlineMs })
          signal?.throwIfAborted()
          const details = new Map(sessionService.getSessionSuggestionMetadata(content.sessions.map(item => item.sessionId)).map(item => [item.id, item]))
          const normalized = needle.toLowerCase()
          const seen = new Set<string>()
          const bodyOnly = content.sessions.flatMap(item => {
            const detail = details.get(item.sessionId)
            // The metadata page is authoritative for title/project matches;
            // filter these from content pages too so pagination cannot repeat them.
            if (seen.has(item.sessionId)) return []
            seen.add(item.sessionId)
            if (detail && [detail.id, detail.title, detail.workDir ?? '', detail.projectPath].some(value => value.toLowerCase().includes(normalized))) return []
            return [detail ?? { id: item.sessionId, title: item.sessionId, projectPath: item.projectPath, modifiedAt: item.modifiedAt }]
          })
          const bodyOffset = Math.max(0, offset - metadata.total)
          return {
            sessions: [...metadata.sessions, ...bodyOnly.slice(bodyOffset, bodyOffset + limit - metadata.sessions.length)],
            total: metadata.total + bodyOnly.length,
            truncated: content.truncated,
            totalIsLowerBound: content.truncated || content.indexUnavailable,
            indexUnavailable: content.indexUnavailable,
          }
        },
        read: (sessionId, options) => sessionService.getSessionHistoryPage(sessionId, { ...options, projectContext: false }),
        exists: async sessionId => Boolean(await sessionService.getSessionSummary(sessionId)),
        existsForPower: sessionId => sessionService.hasSessionStrict(sessionId),
        titles: sessionIds => {
          const titles: Record<string, string> = {}
          // The index can briefly contain both the source placeholder and the
          // worktree transcript. Rows are newest-first; keep the first useful
          // title instead of letting an older duplicate or Untitled overwrite it.
          for (const item of sessionService.getSessionSuggestionMetadata(sessionIds)) {
            const title = item.title.trim()
            if (!title) continue
            if (!(item.id in titles) || titles[item.id] === 'Untitled Session') {
              titles[item.id] = title
            }
          }
          return titles
        },
        teamMemberIdentities: listLeadTeamMemberIdentities,
        worktrees,
        async prepareReusedSession(sessionId, path, title, runtime) {
          if (await sessionService.getSessionWorkDir(sessionId) !== path) throw ApiError.conflict('Session workspace changed')
          await prepareSession(sessionId, path, title, runtime)
        },
        async create(callerSessionId, input) {
          const workDir = input.workDir ?? await sessionService.getSessionWorkDir(callerSessionId)
          if (!workDir) throw new ApiError(409, 'The source session working directory is unavailable', 'SESSION_WORKSPACE_UNAVAILABLE')
          // Inherit permissions independently of model selection: a removed parent
          // provider must not block a valid replacement chosen for this child.
          const [repository, source] = await Promise.all([
            input.worktreePath ? undefined : getRepositoryContext(workDir),
            sessionService.getSessionLaunchInfo(callerSessionId),
          ])
          const permissionMode = source?.permissionMode ?? await settingsService.getPermissionMode()
          if (repository && repository.state !== 'ok' && repository.state !== 'not_git_repo') throw new ApiError(400, `Cannot resolve the target repository (${repository.state}); no session was created`, 'SESSION_REPOSITORY_UNAVAILABLE')
          const selection = input.runtime
            ? await validateSessionRuntime(input.runtime)
            : await resolveCollaborationRuntime(callerSessionId, input)
          if (input.worktreePath) {
            const candidates = await worktrees(callerSessionId, input.worktreePath, input.workDir)
            requireDelegationWorktree(candidates, input.worktreePath, input.worktreeRevision)
          }
          const created = await sessionService.createSession(input.worktreePath ?? workDir, repository?.state === 'ok' ? { worktree: true } : undefined, permissionMode)
          if (!input.worktreePath) await prepareSession(created.sessionId, created.workDir, input.title ?? input.prompt.slice(0, 80), selection, permissionMode)
          return created
        },
      },
      runtime: {
        apply: applyCollaborationRuntime,
        stopAndWait: stopCollaborationRuntime,
        getState: getSessionTurnState,
        async start(sessionId, message) {
          if (!endpoint.serverPort) throw new Error('Desktop session host is not running')
          await getCollaborationRuntime(sessionId)
          const ack = await submitSessionTurn(sessionId, message.content, {
            ...endpoint, messageId: message.id, sourceSessionId: message.sourceSessionId,
            canSend: () => service.canDeliver(message.id), beforeSend: () => service.beginDelivery(message.id),
          })
          return ack.status
        },
        async enqueue(sessionId, message) {
          // The CLI checks its own run loop. The previous turn can finish while the frame is in flight.
          const result = await conversationService.requestControl(sessionId, {
            subtype: 'enqueue_session_message', message_id: message.id,
            sender_session_id: message.sourceSessionId, text: message.content, start_if_idle: true,
          }, 10_000, undefined,
            () => !isSessionTurnStopped(sessionId) && service.canDeliver(message.id),
            () => service.beginDelivery(message.id),
          )
          if (result.status !== 'consumed' && result.status !== 'queued') {
            throw new ControlRequestOutcomeUnknownError('enqueue_session_message')
          }
          return result.status
        },
        async stop(sessionId) { stopSessionTurn(sessionId) },
      },
    })
    const owner: CollaborationOwner = { root, service, loaded: false, recovering: false }
    current = owner
    powerActivityClock.changed()
  }
  return current
}

function loadOwner(owner: CollaborationOwner): Promise<void> {
  return owner.ready ??= owner.service.loadForPowerActivity({ reload: true }).then(() => {
    owner.loaded = true
    if (current === owner) powerActivityClock.changed()
  }, error => {
    owner.ready = undefined
    throw error
  })
}

function assertCurrentOwner(owner: CollaborationOwner) {
  if (current !== owner || owner.root !== getEchoFlowConfigDir()) throw ApiError.conflict('Collaboration host changed')
}

async function recoverOwner(owner: CollaborationOwner): Promise<void> {
  try {
    await owner.service.recover()
  } catch (error) {
    // An atomic replacement may have succeeded despite the error. Require
    // fresh evidence before a subsequent request can recover this owner.
    owner.loaded = false
    owner.ready = undefined
    owner.recovery = undefined
    throw error
  } finally {
    owner.recovering = false
    if (current === owner) powerActivityClock.changed()
  }
}

/** Reading the task list must never initiate collaboration recovery or dispatch. */
export async function readSessionCompletionStates() {
  const owner = getSessionCollaborationOwner()
  if (!owner.loaded) await loadOwner(owner)
  await owner.recovery
  assertCurrentOwner(owner)
  return owner.service.listCompletionStates()
}

export async function getSessionCollaborationService(): Promise<SessionCollaborationService> {
  const owner = getSessionCollaborationOwner()
  // Join an active recovery before yielding. Its rejection invalidates the
  // successful read that allowed it to start.
  if (!owner.loaded) await loadOwner(owner)
  assertCurrentOwner(owner)
  // Validation may inspect the loaded state but must not rewrite it. Normal
  // API/admission access owns recovery, and migration drain waits for its writes.
  if (!migrationMaintenance.isActive && !owner.recovery) {
    owner.recovering = true
    powerActivityClock.changed()
    owner.recovery = migrationMaintenance.track(recoverOwner(owner))
  }
  await owner.recovery
  assertCurrentOwner(owner)
  return owner.service
}

// Nested results and incomplete envelopes cannot settle a root turn.
function isRootResult(message: Record<string, unknown>) {
  return message.type === 'result' && !message.parent_tool_use_id && typeof message.is_error === 'boolean'
}

// Control IDs are scoped to the current host. MCP registration, model changes
// and inbox acknowledgments share the same response envelope as approvals.
type SessionApprovals = Map<string, Map<string, string | undefined>>
const observedApprovals = new WeakMap<SessionCollaborationService, SessionApprovals>()

export async function handleSessionCollaborationEvent(
  service: SessionCollaborationService, event: SessionTurnEvent, retention = eventRetention(event),
): Promise<boolean> {
  if (isSideChatId(event.sessionId)) return false
  // A renderer input arrives before the CLI is started. Only reopen its fence
  // here; the shared admission's committed event proves the SDK can accept the
  // pending collaboration inbox without racing process startup.
  if (event.type !== 'output') {
    if (event.type === 'stopped' || event.type === 'deleted') observedApprovals.get(service)?.delete(event.sessionId)
    if (event.type === 'user-input') await service.onUserInput(event.sessionId, { dispatch: false, retention })
    else if (event.type === 'input-committed') {
      await service.onSessionState(event.sessionId, 'running', undefined, undefined, undefined, retention)
    } else if (event.type === 'stopped') await service.onStopped(event.sessionId)
    else if (event.type === 'deleted') await service.onDeleted(event.sessionId)
    return false
  }
  const message = event.message
  let collaborationStateChanged = false
  if (message.type === 'system' && message.subtype === 'session_message_receipt' && message.status === 'consumed') {
    await service.onMessageConsumed(message.message_id, event.sessionId)
    collaborationStateChanged = true
  } else if (isRootResult(message)) {
    // A lead can finish while its workers still have pending requests. Keep
    // their decisions observable without carrying dead CLI requests forward.
    const sessions = observedApprovals.get(service)
    const pending = sessions?.get(event.sessionId)
    if (pending) {
      const live = new Set([
        ...conversationService.getPendingPermissionRequests(event.sessionId),
        ...computerUseApprovalService.getPendingRequests(event.sessionId),
      ].map(request => request.requestId))
      for (const id of pending.keys()) if (!live.has(id)) pending.delete(id)
      if (!pending.size) sessions?.delete(event.sessionId)
    }
    const succeeded = !message.is_error && (!message.subtype || message.subtype === 'success')
    await service.onSessionState(event.sessionId, succeeded ? 'completed' : 'failed',
      String(message.result ?? message.errors?.join('\n') ?? '').slice(0, 8000), message.uuid, event.scheduledResult, retention)
    collaborationStateChanged = true
  } else if (message.type === 'control_request' && message.request?.subtype === 'can_use_tool') {
    if (typeof message.request_id !== 'string' || !message.request_id) return false
    const sessions: SessionApprovals = observedApprovals.get(service) ?? new Map()
    const pending = sessions.get(event.sessionId) ?? new Map<string, string | undefined>()
    pending.set(message.request_id, message.request.request_instance_id)
    sessions.set(event.sessionId, pending)
    observedApprovals.set(service, sessions)
    await service.onSessionState(event.sessionId, 'blocked',
      `Waiting for permission: ${message.request.tool_name ?? 'tool'}`, message.request_id, undefined, retention)
    collaborationStateChanged = true
  } else if (message.type === 'control_response' || message.type === 'control_cancel_request') {
    const requestId = message.response?.request_id ?? message.request_id
    const sessions = observedApprovals.get(service)
    const pending = sessions?.get(event.sessionId)
    if (!pending?.has(requestId)) return false
    const instance = pending.get(requestId)
    if (message.request_instance_id !== undefined && instance !== message.request_instance_id) return false
    // A worker can finish before another owner of the same SDK ID. Follow
    // the surviving instance, including an early cancellation during shutdown.
    const remaining = conversationService.getPendingPermissionRequests(event.sessionId, true)
      .find(request => request.requestId === requestId)
    if (remaining) {
      if (remaining.requestInstanceId) pending.set(requestId, remaining.requestInstanceId)
      return false
    }
    pending.delete(requestId)
    if (pending.size) return false
    sessions?.delete(event.sessionId)
    const state = getSessionTurnState(event.sessionId)
    if (state !== 'blocked') {
      await service.onSessionState(event.sessionId, state, undefined, requestId)
      collaborationStateChanged = true
    }
  }
  // The SDK emits every streaming assistant fragment through this observer.
  // Broadcasting a collaboration update for fragments that do not mutate the
  // collaboration state made every renderer refetch the full session list,
  // creating thousands of concurrent requests during multi-agent turns.
  if (!collaborationStateChanged) return false
  sendToSession(event.sessionId, { type: 'system_notification', subtype: 'session_collaboration_updated', data: { sessionId: event.sessionId } })
  return true
}
