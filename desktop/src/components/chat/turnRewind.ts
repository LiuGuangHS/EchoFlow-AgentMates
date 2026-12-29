import {
  sessionsApi,
  type SessionRewindMode,
  type SessionRewindResponse,
  type SessionTurnCheckpoint,
} from '../../api/sessions'
import { ApiError } from '../../api/client'
import { connectionSignal } from '../../api/connectionLifetime'
import { t, type TranslationKey } from '../../i18n'
import { teamStopTarget } from '../../../../src/shared/stopTarget'
import { getPhoneWorkspace } from '../../lib/phoneWorkspace'
import { hasRunningBackgroundTasks } from '../../lib/backgroundTasks'
import {
  approvalConnectionReady, currentHistoryLifecycle, hasPendingPermissionRequests, isEngineUnresolved,
  lastTranscriptUserMessageId, useChatStore, usesNativeAgent,
} from '../../stores/chatStore'
import { useTeamPlanStore } from '../../stores/teamPlanStore'
import { useWorkspaceReviewStore } from '../../stores/workspaceReviewStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'

type Translate = (key: TranslationKey, params?: Record<string, string | number>) => string

type TurnRewindRequest = {
  checkpointTarget: RewindCheckpointTarget
  expectedContent: string
  source?: RewindState
}

export class RewindTargetChangedError extends Error {
  constructor() {
    super(t('chat.rewindTargetChanged'))
  }
}

export type RewindGuard = {
  owner: AbortSignal
  workspace: ReturnType<typeof getPhoneWorkspace>
  lifecycle: number
  historyEpoch: number
}

export function captureRewindGuard(sessionId: string): RewindGuard {
  return {
    owner: connectionSignal(),
    workspace: getPhoneWorkspace(),
    lifecycle: currentHistoryLifecycle(sessionId),
    historyEpoch: useChatStore.getState().sessions[sessionId]?.historyMutationEpoch ?? 0,
  }
}

export function isCurrentRewind(sessionId: string, guard: RewindGuard) {
  const session = useChatStore.getState().sessions[sessionId]
  return !guard.owner.aborted && guard.workspace === getPhoneWorkspace() && currentHistoryLifecycle(sessionId) === guard.lifecycle &&
    !!session && (session.historyMutationEpoch ?? 0) === guard.historyEpoch
}

/** The receipt commits the rewind. Only a verified refresh can authorize a follow-up send. */
export async function reloadRewoundHistory(source: RewindState, rewoundMessageId: string) {
  const { sessionId } = source
  const chat = useChatStore.getState()
  const session = chat.sessions[sessionId]
  if (!session || !isRewindIdle(source, { historyReplaced: source.session?.chatState !== 'idle' })) return false
  try {
    await chat.reloadHistory(sessionId, {
      messages: session.messages,
      backgroundAgentTasks: session.backgroundAgentTasks,
      rewoundMessageId,
    }, { requireApplied: true })
    return isRewindIdle(source, { historyReplaced: true })
  } catch {
    return false
  }
}

// The local sidecar accepts only the saved id and exact original prompt.
// A paired phone talks to a desktop and retains its file checkpoints.
function rewindRequest({ checkpointTarget, expectedContent, source }: TurnRewindRequest, mode?: SessionRewindMode) {
  const { targetUserMessageId, userMessageIndex } = checkpointTarget
  const local = Boolean(getPhoneWorkspace()?.projectRoot)
  if (local && (!targetUserMessageId?.trim() || !expectedContent.trim())) throw new RewindTargetChangedError()
  const body = {
    targetUserMessageId,
    expectedContent,
    ...(local ? { mode: 'conversation' as const } : {
      userMessageIndex,
      ...(checkpointTarget.userMessageCount !== undefined && { expectedUserMessageCount: checkpointTarget.userMessageCount }),
      ...(source?.lastUserMessageId && { expectedLastUserMessageId: source.lastUserMessageId }),
      ...(mode && { mode }),
    }),
    ...(!mode && { dryRun: true }),
  }
  return { local, body }
}

function matchesTarget(result: SessionRewindResponse, targetUserMessageId: string) {
  return result?.target?.targetUserMessageId === targetUserMessageId &&
    Number.isSafeInteger(result.conversation?.messagesRemoved) && result.conversation.messagesRemoved > 0
}

export async function previewTurnRewind(sessionId: string, request: TurnRewindRequest, signal?: AbortSignal) {
  const { checkpointTarget } = request
  const source = request.source ?? captureRewindState(sessionId)
  if (source.sessionId !== sessionId || !isRewindHostCurrent(source)) throw new RewindTargetChangedError()
  const { body } = rewindRequest(request)
  const result = signal
    ? await sessionsApi.rewind(sessionId, body, signal)
    : await sessionsApi.rewind(sessionId, body)
  signal?.throwIfAborted()
  if (!matchesTarget(result, body.targetUserMessageId) ||
      (checkpointTarget.userMessageCount !== undefined && result.target.userMessageCount !== checkpointTarget.userMessageCount) ||
      !isRewindHostCurrent(source) || source.lifecycle !== currentHistoryLifecycle(sessionId) ||
      (source.lastUserMessageId && result.lastUserMessageId && source.lastUserMessageId !== result.lastUserMessageId)) {
    throw new RewindTargetChangedError()
  }
  source.lastUserMessageId ??= result.lastUserMessageId
  return result
}

export type RewindCheckpointTarget = Pick<SessionTurnCheckpoint['target'], 'targetUserMessageId' | 'userMessageIndex'> & {
  userMessageCount?: number
}

/** Capture the user's view before a preview or a confirmation can yield. */
export function captureRewindState(sessionId: string, lastCheckpointId?: string) {
  const session = useChatStore.getState().sessions[sessionId]
  const guard = captureRewindGuard(sessionId)
  return {
    sessionId,
    ...guard,
    projectRoot: guard.workspace?.projectRoot,
    remote: guard.workspace?.remote,
    session,
    team: teamStopTarget(useTeamPlanStore.getState().bySession[sessionId]?.plan),
    lastUserMessageId: (session && lastTranscriptUserMessageId(session)) ?? lastCheckpointId,
  }
}

export type RewindState = ReturnType<typeof captureRewindState>

export function isRewindHostCurrent(source: RewindState) {
  const workspace = getPhoneWorkspace()
  return !source.owner.aborted && source.workspace === workspace &&
    source.projectRoot === workspace?.projectRoot && source.remote === workspace?.remote
}

// A successful stop can flush partial output and a reload replaces the list.
// Neither should hide a concurrent send, replay, approval or background task.
export function isRewindIdle(source: RewindState, options?: { historyReplaced: boolean }): boolean {
  const current = useChatStore.getState().sessions[source.sessionId]
  return Boolean(isRewindHostCurrent(source) && isCurrentRewind(source.sessionId, source) &&
    current && source.session && !current.isSwitchingProject && !usesNativeAgent(current) && !isEngineUnresolved(current) &&
    (options?.historyReplaced || current.messages === source.session.messages) &&
    current.turnStartRevision === source.session.turnStartRevision &&
    current.connectionState === source.session.connectionState && !current.awaitingReconnectSync &&
    current.chatState === 'idle' && !current.stopTurnId && !current.pendingStop && !current.isPreparingTurn &&
    !current.activeThinkingId && !current.activeToolUseId && !current.activeToolName && !current.streamingText.trim() &&
    !hasPendingPermissionRequests(current) && !hasRunningBackgroundTasks(current.backgroundAgentTasks))
}

/**
 * The one way the chat surface rewinds a turn. Both "undo this turn" and
 * "edit and resend" go through it, so a rewind always stops the live turn
 * first, addresses the server's authoritative checkpoint target, and drops the
 * review state of the turns it removed. Reloading history and what happens to
 * the prompt afterwards are the caller's business.
 */
export async function rewindToTurnCheckpoint(
  sessionId: string,
  request: TurnRewindRequest & {
    previewToken?: string
    restoreRevision?: string
    isCurrent?: () => boolean
  },
  mode: SessionRewindMode,
): Promise<SessionRewindResponse> {
  const chatStore = useChatStore.getState()
  const source = request.source ?? captureRewindState(sessionId)
  const original = source.session
  const current = chatStore.sessions[sessionId]
  if (source.sessionId !== sessionId || !original || !current || !isRewindHostCurrent(source) || request.isCurrent?.() === false) {
    throw new Error(t('chat.stopTargetChanged'))
  }
  if (!isCurrentRewind(sessionId, source) || current.isSwitchingProject ||
      usesNativeAgent(current) || isEngineUnresolved(current) || current.antigravity?.state === 'active') {
    throw new Error(t('chat.stopTargetChanged'))
  }
  if (request.source && !approvalConnectionReady(current)) throw new Error(t('chat.stopUnavailable'))
  const { local, body } = rewindRequest({ ...request, source }, mode)
  const running = original.chatState !== 'idle'
  if (running) {
    // A delayed dialog needs a verifiable target. Only synchronous legacy
    // callers can still request the original immediate, unscoped Stop.
    if (request.source && !original.stopTurnId) throw new Error(t('chat.stopUnavailable'))
    if (current.messages !== original.messages ||
        current.turnStartRevision !== original.turnStartRevision ||
        current.chatState === 'idle' || current.isPreparingTurn || hasPendingPermissionRequests(current) ||
        hasRunningBackgroundTasks(current.backgroundAgentTasks)) {
      throw new Error(t('chat.stopTargetChanged'))
    }
    if (!chatStore.stopGeneration(sessionId, {
      turnId: original.stopTurnId ?? null, team: source.team, notifyOnFailure: false, forRewind: true,
    })) throw new Error(t('chat.stopUnavailable'))
    const failure = await useChatStore.getState().sessions[sessionId]?.pendingStop?.result
    if (failure) throw new Error(failure)
    if (!isCurrentRewind(sessionId, source) || useChatStore.getState().sessions[sessionId]?.chatState !== 'idle') {
      throw new RewindTargetChangedError()
    }
  }
  if (request.isCurrent?.() === false || !isRewindIdle(source, { historyReplaced: running })) {
    throw new Error(t('chat.stopTargetChanged'))
  }

  const { checkpointTarget } = request
  const result = await sessionsApi.rewind(sessionId, {
    ...body,
    ...(request.previewToken !== undefined && { previewToken: request.previewToken }),
    ...(body.mode === 'both' && request.restoreRevision && { expectedRestoreRevision: request.restoreRevision }),
    ...(running && original.stopTurnId && { stoppedTurnId: original.stopTurnId }),
  })
  if (!isRewindHostCurrent(source) || !matchesTarget(result, body.targetUserMessageId) ||
      (checkpointTarget.userMessageCount !== undefined && result.target.userMessageCount !== checkpointTarget.userMessageCount) ||
      (source.lastUserMessageId && result.lastUserMessageId && source.lastUserMessageId !== result.lastUserMessageId)) {
    throw new RewindTargetChangedError()
  }
  const removed = result?.conversation?.removedMessageIds
  // Older desktop hosts may omit either receipt field.
  if ((local || result?.mode !== undefined) && result?.mode !== body.mode) throw new RewindTargetChangedError()
  if ((local || removed !== undefined) && (!Array.isArray(removed) ||
      removed.length !== result.conversation.messagesRemoved || removed[0] !== body.targetUserMessageId)) {
    throw new RewindTargetChangedError()
  }

  useWorkspaceStore.getState().pruneTurnReviewTabs(sessionId, checkpointTarget.userMessageIndex)
  useWorkspaceReviewStore.getState().clearTurnReviews(sessionId, checkpointTarget.userMessageIndex)
  return result
}

/**
 * Each branch has to match what actually happened on disk: nothing was
 * restored in conversation mode, and in `both` mode a turn that also wrote
 * off-checkpoint left changes behind. A plain success would overstate both.
 */
export function describeRewindResult(
  result: SessionRewindResponse,
  mode: SessionRewindMode,
  t: Translate,
): { type: 'success' | 'warning'; message: string } {
  const count = result.conversation.messagesRemoved
  const appliedMode = result.mode ?? mode
  const leftBehind = appliedMode === 'both' ? result.unverifiedChangeSources ?? [] : []
  return {
    type: leftBehind.length > 0 ? 'warning' : 'success',
    message: appliedMode === 'conversation'
      ? t('chat.rewindSuccessConversationOnly', { count })
      : leftBehind.length > 0
        ? t('chat.rewindSuccessPartialCoverage', { count, sources: leftBehind.join(', ') })
        : result.code.available
          ? t('chat.rewindSuccessWithCode', { count })
          : t('chat.rewindSuccessConversationOnly', { count }),
  }
}

/** The server's own explanation when it gave one, otherwise the error text. */
export function getApiErrorMessage(error: unknown): string {
  return error instanceof ApiError
    ? typeof error.body === 'object' && error.body && 'message' in error.body
      ? String((error.body as { message: unknown }).message)
      : error.message
    : error instanceof Error
      ? error.message
      : String(error)
}
