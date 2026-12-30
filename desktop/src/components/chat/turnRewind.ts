import {
  sessionsApi,
  type SessionRewindMode,
  type SessionRewindResponse,
  type SessionTurnCheckpoint,
} from '../../api/sessions'
import { ApiError, ApiResponseParseError } from '../../api/client'
import { connectionSignal } from '../../api/connectionLifetime'
import { t, type TranslationKey } from '../../i18n'
import { teamStopTarget } from '../../../../src/shared/stopTarget'
import { getPhoneWorkspace } from '../../lib/phoneWorkspace'
import { getSessionWorkspaceState } from '../../lib/sessionWorkspace'
import { hasRunningBackgroundTasks } from '../../lib/backgroundTasks'
import { isTeamPlanActive } from '../../lib/teamRunning'
import { getMemberWorkState, resolveTeamMemberIdentity } from '../agentTeams/agentTeamsModel'
import {
  approvalConnectionReady, currentHistoryLifecycle, hasPendingPermissionRequests, isCurrentRewindHost as isRewindHostCurrent, isEngineUnresolved,
  lastTranscriptUserMessageId, useChatStore, usesNativeAgent, type PerSessionState,
} from '../../stores/chatStore'
import { useSessionStore } from '../../stores/sessionStore'
import { getTabLastViewed, useTabStore } from '../../stores/tabStore'
import { useTeamPlanStore } from '../../stores/teamPlanStore'
import { useTeamStore } from '../../stores/teamStore'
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

export class RewindOutcomeUnknownError extends RewindTargetChangedError {
  readonly historyReplaced: boolean

  constructor(historyReplaced: boolean) {
    super()
    this.historyReplaced = historyReplaced
  }
}

function mayHaveCommitted(error: unknown) {
  return error instanceof TypeError || error instanceof ApiResponseParseError ||
    (error instanceof ApiError && error.status >= 500) ||
    (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError' ||
      error.message === 'Host unavailable' || error.message.startsWith('Request timed out')))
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
export async function reloadRewoundHistory(source: RewindState, rewoundMessageId: string, receipt: 'confirmed' | 'unknown' = 'confirmed') {
  const { sessionId } = source
  const chat = useChatStore.getState()
  const session = chat.sessions[sessionId]
  if (!session || !isRewindIdle(source, { historyReplaced: source.session?.chatState !== 'idle' })) return false
  try {
    await chat.reloadHistory(sessionId, {
      messages: session.messages,
      backgroundAgentTasks: session.backgroundAgentTasks,
      rewoundMessageId,
      rewindConfirmed: receipt === 'confirmed',
    }, { requireApplied: true })
    return isRewindIdle(source, { historyReplaced: true })
  } catch {
    return false
  }
}

export function retryRewoundHistory(sessionId: string, retry: NonNullable<PerSessionState['rewindHistoryRetry']>) {
  const source = captureRewindState(sessionId)
  if (source.session?.rewindHistoryRetry !== retry || source.session.historyStatus === 'loading' ||
      !isRewindHostCurrent(retry.host) || !approvalConnectionReady(source.session) ||
      useTabStore.getState().activeTabId !== sessionId) return
  void reloadRewoundHistory(source, retry.messageId)
}

// The local sidecar accepts only the saved id and exact original prompt.
// A paired phone talks to a desktop and retains its file checkpoints.
function rewindRequest({ checkpointTarget, expectedContent, source }: TurnRewindRequest, mode?: SessionRewindMode) {
  const { targetUserMessageId, userMessageIndex } = checkpointTarget
  const local = Boolean(getPhoneWorkspace()?.projectRoot)
  if (!targetUserMessageId?.trim() || (local && !expectedContent.trim())) throw new RewindTargetChangedError()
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

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function matchesTarget(result: SessionRewindResponse, target: RewindCheckpointTarget, windowed = false) {
  const actual = result?.target
  // A partial transcript can omit a prefix. Once the preview supplies a
  // count, the commit must agree with its absolute position.
  return actual?.targetUserMessageId === target.targetUserMessageId &&
    Number.isSafeInteger(actual.userMessageIndex) && actual.userMessageIndex >= 0 &&
    Number.isSafeInteger(actual.userMessageCount) && actual.userMessageCount > actual.userMessageIndex &&
    (actual.userMessageIndex === target.userMessageIndex ||
      (windowed && target.userMessageCount === undefined && actual.userMessageIndex > target.userMessageIndex)) &&
    (target.userMessageCount === undefined || actual.userMessageCount === target.userMessageCount) &&
    Number.isSafeInteger(result.conversation?.messagesRemoved) && result.conversation.messagesRemoved > 0 &&
    typeof result.code?.available === 'boolean' && Array.isArray(result.code.filesChanged) &&
    result.code.filesChanged.every(nonEmptyString) &&
    (result.previewToken === undefined || nonEmptyString(result.previewToken)) &&
    (result.lastUserMessageId === undefined || nonEmptyString(result.lastUserMessageId)) &&
    (result.restoreRevision === undefined || nonEmptyString(result.restoreRevision)) &&
    (result.restoreAvailable === undefined || typeof result.restoreAvailable === 'boolean') &&
    (result.unverifiedChangeSources === undefined ||
      (Array.isArray(result.unverifiedChangeSources) && result.unverifiedChangeSources.every(nonEmptyString)))
}

export async function previewTurnRewind(sessionId: string, request: TurnRewindRequest, signal?: AbortSignal) {
  const { checkpointTarget } = request
  const source = request.source ?? captureRewindState(sessionId)
  const current = useChatStore.getState().sessions[sessionId]
  if (source.sessionId !== sessionId || !isRewindHostCurrent(source) || !isRewindPanelCurrent(source) ||
      current?.rewindHistoryRetry || !supportsTurnRewind(current) || hasActiveTeamWork(sessionId)) {
    throw new RewindTargetChangedError()
  }
  const { body } = rewindRequest(request)
  const result = signal
    ? await sessionsApi.rewind(sessionId, body, signal)
    : await sessionsApi.rewind(sessionId, body)
  signal?.throwIfAborted()
  if (!matchesTarget(result, checkpointTarget, source.session?.historyWindowed) || !isRewindPanelCurrent(source) ||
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
    tabView: useTabStore.getState().activeTabId === sessionId ? getTabLastViewed(sessionId) : undefined,
    panelLeft: false,
    team: teamStopTarget(useTeamPlanStore.getState().bySession[sessionId]?.plan),
    lastUserMessageId: (session && lastTranscriptUserMessageId(session)) ?? lastCheckpointId,
  }
}

export type RewindState = ReturnType<typeof captureRewindState>

// A first-turn rewind can unmount MessageList. The tab visit survives that
// transition, but changes on a round trip to another session.
export function isRewindPanelCurrent(source: RewindState) {
  return !source.panelLeft && (source.tabView === undefined ||
    (useTabStore.getState().activeTabId === source.sessionId && getTabLastViewed(source.sessionId) === source.tabView))
}

function rewindWorkspaceAvailable(source: RewindState) {
  const listed = useSessionStore.getState().sessions.find(row => row.id === source.sessionId)
  return !!source.projectRoot || getSessionWorkspaceState(listed) === 'available'
}

export { isRewindHostCurrent }

export function supportsTurnRewind(session: PerSessionState | undefined) {
  return !!session && !usesNativeAgent(session) && !isEngineUnresolved(session) && session.antigravity?.state !== 'active'
}

// Stop also owns idle team processes. Rewind only waits for active work
// belonging to the current lead.
export function hasActiveTeamWork(
  sessionId: string,
  entry = useTeamPlanStore.getState().bySession[sessionId],
  workbench = useTeamStore.getState().workbenchesBySession[sessionId],
) {
  if (!entry?.plan || entry.plan.sessionId !== sessionId || !isTeamPlanActive(entry.plan)) return false
  const { plan, control } = entry
  if (plan.state === 'launching') return true
  if (control?.members.some(member =>
    member.state === 'running' || member.state === 'resuming' ||
    (member.state === 'waiting_approval' && control.state === 'running'),
  )) return true

  // A snapshot may outlive its team. Only a matching live roster can fill
  // missing control data or report an automatic retry between worker turns.
  const snapshot = workbench?.snapshots.at(-1)
  if (!snapshot || snapshot.deletedAt || snapshot.native?.state === 'stopped' ||
      workbench?.disconnected || workbench?.source === 'archive' || workbench?.source === 'transcript') return false
  const { team } = snapshot
  if (team.name !== plan.teamName || team.incarnationId !== plan.incarnationId || team.leadSessionId !== sessionId) return false
  return team.members.some(member => {
    const work = getMemberWorkState(member)
    if (control) {
      return work === 'retrying' && control.members.some(row => row.sessionId === member.sessionId && row.state === 'idle')
    }
    const busy = work === 'retrying' || work === 'restarting' || (work === 'working' && member.activity === 'active')
    return busy && !resolveTeamMemberIdentity(team, member.agentId).isLead
  })
}

// A successful stop can flush partial output and a reload replaces the list.
// Neither should hide a concurrent send, replay, approval or background task.
export function isRewindIdle(source: RewindState, options?: { historyReplaced: boolean }): boolean {
  const current = useChatStore.getState().sessions[source.sessionId]
  return Boolean(isRewindHostCurrent(source) && isCurrentRewind(source.sessionId, source) &&
    current && source.session && !current.isSwitchingProject && supportsTurnRewind(current) &&
    (options?.historyReplaced || current.messages === source.session.messages) &&
    current.turnStartRevision === source.session.turnStartRevision &&
    current.connectionState === source.session.connectionState && !current.awaitingReconnectSync &&
    current.chatState === 'idle' && current.cliRunState !== 'running' &&
    !current.stopTurnId && !current.pendingStop && !current.isPreparingTurn &&
    !current.activeThinkingId && !current.activeToolUseId && !current.activeToolName && !current.streamingText.trim() &&
    !hasPendingPermissionRequests(current) && !hasRunningBackgroundTasks(current.backgroundAgentTasks) &&
    !hasActiveTeamWork(source.sessionId))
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
  if (source.sessionId !== sessionId || !original || !current || !isRewindHostCurrent(source) ||
      !isRewindPanelCurrent(source) || !rewindWorkspaceAvailable(source) || request.isCurrent?.() === false) {
    throw new Error(t('chat.stopTargetChanged'))
  }
  if (!isCurrentRewind(sessionId, source) || current.isSwitchingProject || current.rewindHistoryRetry || !supportsTurnRewind(current)) {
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
        hasRunningBackgroundTasks(current.backgroundAgentTasks) || hasActiveTeamWork(sessionId)) {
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
  if (request.isCurrent?.() === false || !isRewindPanelCurrent(source) || !rewindWorkspaceAvailable(source) ||
      !isRewindIdle(source, { historyReplaced: running }) ||
      (request.source && !approvalConnectionReady(useChatStore.getState().sessions[sessionId]))) {
    throw new Error(t('chat.stopTargetChanged'))
  }

  const { checkpointTarget } = request
  let result: SessionRewindResponse
  try {
    result = await sessionsApi.rewind(sessionId, {
      ...body,
      ...(request.previewToken !== undefined && { previewToken: request.previewToken }),
      ...(body.mode === 'both' && request.restoreRevision && { expectedRestoreRevision: request.restoreRevision }),
      ...(running && original.stopTurnId && { stoppedTurnId: original.stopTurnId }),
    })
  } catch (error) {
    if (!isRewindHostCurrent(source) || !mayHaveCommitted(error)) throw error
    // Only read back the original history. A missing receipt cannot authorize
    // another rewind, a file restore or a follow-up send.
    const applied = await reloadRewoundHistory(source, body.targetUserMessageId, 'unknown')
    throw new RewindOutcomeUnknownError(applied)
  }
  if (!isRewindHostCurrent(source) || !matchesTarget(result, checkpointTarget) ||
      (source.lastUserMessageId && result.lastUserMessageId && source.lastUserMessageId !== result.lastUserMessageId)) {
    throw new RewindTargetChangedError()
  }
  const removed = result?.conversation?.removedMessageIds
  // Older desktop hosts may omit either receipt field.
  if ((local || result?.mode !== undefined) && result?.mode !== body.mode) throw new RewindTargetChangedError()
  if ((local || removed !== undefined) && (!Array.isArray(removed) ||
      removed.length !== result.conversation.messagesRemoved || removed[0] !== body.targetUserMessageId ||
      !removed.every(nonEmptyString))) {
    throw new RewindTargetChangedError()
  }

  if (isCurrentRewind(sessionId, source)) {
    useWorkspaceStore.getState().pruneTurnReviewTabs(sessionId, checkpointTarget.userMessageIndex)
    useWorkspaceReviewStore.getState().clearTurnReviews(sessionId, checkpointTarget.userMessageIndex)
  }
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
