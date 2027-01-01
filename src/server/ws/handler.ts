import { parseExpertiseSelection } from '../../shared/expertise.js'
import { baseProviderModelId, resolveProviderSlotModelId } from '../../shared/providerModelSlots.js'
import { matchPromptCommand } from '../../shared/promptCommand.js'
import { getCommandMetadata, readStoredPromptCommand } from '../../utils/commandMetadata.js'
import { readRuntimeModes, reportedServiceTier, sameRuntimeModes, supportsClaudeFast, supportsClaudeXHigh, type FastModeStatus, type RuntimeConfig, type RuntimeModes } from '../../shared/runtimeModes.js'

import { getMobileActivityTiming, mobileActivityClock } from './mobileActivityClock.js'
import { permissionDecision, type SessionAttention } from '../../shared/sessionAttentionSnapshot.js'

import { captureSideChatStartup, getSideChat, isSideChatId, verifySideChatRoots } from '../services/sideChatRegistry.js'

import { runtimeIncomplete, runtimeTurnOutput } from '../services/runtimeTurnOutput.js'

import { cancelRuntimeSuggestion, suggestRuntimePrompt } from '../services/runtimePromptAssist.js'

import { antigravityInstallation } from '../services/antigravityLifecycle.js'
import { startNativeAgent } from '../services/nativeAgentRuntime.js'
import { nativeHistory, runtimeTranscriptVersion, terminalDelivery, type NativeDelivery } from '../services/nativeDelivery.js'
import { nativeMessageBytes } from '../runtime/dshNativeDriver.js'

import { startRuntimeFileHistory } from '../services/runtimeFileHistory.js'

import { withRuntimeHistory } from '../services/runtimeHistory.js'

import { migrationMaintenance } from '../migrationMaintenance.js'

import type { ServerWebSocket } from 'bun'

import { isRuntimeIdentifier, persistRuntimeConfiguration, startAntigravitySession } from '../services/sessionExecutionBinding.js'

import { isAbsolute } from 'node:path'

import { PRODUCT_NAME } from '../../utils/productIdentity.generated.js'

import { readScheduledTaskMetadata, scheduledTaskDisplayText, type ScheduledTaskMetadata } from '../../utils/scheduledTaskMessage.js'

import { sessionMessageUuid } from '../../utils/sessionMessageInbox.js'

import { parseSessionCollaborationEnvelope } from '../../utils/sessionCollaborationEnvelope.js'

import type { TeamPlanRecord } from '../../shared/teamPlan.js'
import { teamStopTarget } from '../../shared/stopTarget.js'
import { withTimeout } from '../../utils/sleep.js'
import { findTeamPlanForSession } from '../../utils/swarm/teamPlanStore.js'

import { isShutdownTeamPrompt } from '../../utils/swarm/teamShutdownPrompt.js'

import { isTeamLeadNotice } from '../../utils/swarm/teamLeadNotice.js'

import { admitSessionUserTurn, emitSessionTurnEvent, runtimeTurnMessage } from '../services/sessionTurnEvents.js'

import type { RuntimeHost } from '../runtime/controlPlane.js'

import { NativeHistoryMismatchError, RuntimeConfigurationUnknownError, type RuntimeConfigKey, type RuntimeEvent, type RuntimeSession } from '../runtime/contract.js'

import type { BrowserSessions } from '../services/browserSessions.js'

import type { AntigravityLocalTools } from '../services/antigravityLocalTools.js'
import { prepareQuestionImages } from '../services/antigravityTurnTools.js'

import type { BrowserSummary } from '../services/browserUseService.js'

import { SessionTurnOwnership } from '../services/sessionTurnOwnership.js'

import { ApiError } from '../middleware/errorHandler.js'
import { echoFlowSiHubOAuthService } from '../services/echoFlowSiHubOAuthService.js'

import type { SessionRuntimeSelection } from '../../shared/sessionDelegation.js'

import {
  hasCurrentProviderAccount, resolveSessionRuntime, runtimeProviderBinding, sessionRuntimeMetadata, validateSessionRuntime,
} from '../services/sessionModelCatalog.js'

import { resolveSessionReferenceContext, runtimeReferenceContext, splitSessionReferenceContext } from '../services/sessionReferenceContext.js'

export type SessionConnection = Pick<ServerWebSocket<WebSocketData>, 'data' | 'send' | 'close'>

import type {
  AgentRunStreamMessage,
  ClientMessage,
  PermissionMode,
  ServerMessage,
  StopTarget,
  TokenUsage,
  TurnTiming,
} from './events.js'

import { CLI_RUNTIME_APPLIED_EVENT, RUNTIME_CONFIG_APPLIED_EVENT } from './events.js'

import { resolveClaudeCodeRuntimeId, resolveClaudeCodeRuntimePath, type ClaudeCodeRuntimeId } from '../services/claudeCodeRuntimeService.js'

import { PLAN_EXECUTION_CONTINUE_MESSAGE } from '../../constants/messages.js'
import { INTERRUPT_MESSAGE, INTERRUPT_MESSAGE_FOR_TOOL_USE } from '../../utils/messages.js'

import * as os from 'node:os'
import { isMobileSidecar } from '../../utils/desktopBundledCli.js'

import {
  ConversationStartupError,
  ControlRequestNotSentError,
  ControlRequestOutcomeUnknownError,
  conversationService,
  type PendingPermissionRequest,
  type ScheduledTaskProcess,
} from '../services/conversationService.js'

import { endTeamsForParent, hasActiveTeamWorkForParent, hasApprovedTeamAddition, listTeamPlanRuntimeParentIds, noteLeadUserMessage } from '../services/teamPlanRuntime.js'

import { powerActivityClock } from '../services/powerActivityClock.js'

import { releasePowerActivityLease } from '../services/powerActivityLease.js'

import { computerUseApprovalService } from '../services/computerUseApprovalService.js'

import {
  sessionService,
  type SessionLaunchInfo,
} from '../services/sessionService.js'

import { SettingsService } from '../services/settingsService.js'
import { getEchoFlowConfigDir } from '../services/echoFlowConfigRoot.js'

import { providerEditRevision, ProviderService } from '../services/providerService.js'
import type { SavedProvider } from '../types/provider.js'

import {
  getPresetDefaultEnv,
  getPresetReasoningProviderKind,
  isManagedProviderDefault,
} from '../services/providerRuntimeEnv.js'

import { isOpenAIOfficialProviderId } from '../services/openaiOfficialProvider.js'

import { isGrokOfficialProviderId } from '../services/grokOfficialProvider.js'

import {
  DEEPSEEK_ACCOUNT_PROVIDER,
  isDeepSeekAccountProviderId,
} from '../services/deepseekAccountProvider.js'

import { getDesktopOpenAICodexModelCatalog } from '../services/openaiModelCatalog.js'

import {
  OPENAI_DEFAULT_MAIN_MODEL,
  getOpenAIModelCatalogEntry,
  isOpenAIReasoningEffort,
} from '../../services/openaiAuth/models.js'

import { GROK_DEFAULT_MAIN_MODEL, resolveGrokModel } from '../../services/grokAuth/models.js'

import { getDesktopGrokModelCatalog } from '../services/grokModelCatalog.js'

import { resolveClaudeOfficialRuntimeModel } from '../services/claudeOfficialRuntime.js'

import {
  getModelReasoningCapabilityOverride,
  isModelReasoningEffort,
  MODEL_REASONING_EFFORTS,
  normalizeModelReasoningEffort,
  resolveModelReasoningProfile,
} from '../../shared/modelReasoning.js'

import { resolveEchoFlowSiHubFormat } from '../../shared/modelApiFormats.js'

import { readLegacyProductEnv } from '../../shared/brandCompatibility.js'

import { diagnosticsService } from '../services/diagnosticsService.js'

import {
  buildConversationTitleInput,
  deriveTitle,
  generateTitle,
  resolveTitleLanguagePreference,
  saveAiTitle,
  type TitleConversationTurn,
} from '../services/titleService.js'

import { parseSlashCommand } from '../../utils/slashCommandParsing.js'

import { archiveRemoteSession } from '../../utils/teleport/api.js'

import {
  prepareRuntimeWorkspace,
  shouldCreateWorktreeForSessionLaunch,
  verifyRuntimeWorkspace,
  withRuntimeCheckout,
} from '../services/repositoryLaunchService.js'

import { getDisconnectGraceMs } from './disconnectGraceConfig.js'

import {
  isPetClientMessageAllowed,
  toPetServerMessage,
} from '../petAccessPolicy.js'

import {
  activeBackgroundTaskIds,
  activeAgentTasks,
  activeNonAgentTasks,
  authoritativeStoppedTaskIds,
  agentStopRequestedSessions,
  nonAgentStopRequestedSessions,
  runtimeExitStoppedSessions,
  runtimeExitFailedSessions,
  getCliBackgroundTaskLifecycle,
  isAgentTaskType,
  untrackCliBackgroundTask,
  clearAgentRuntimeState,
  markTaskAuthoritativelyStopped,
  hasActiveBackgroundTasks,
  clearAgentStopFinalizationRetry,
  markActiveAgentsStopping,
} from './agentTaskState.js'

import type {
  ActiveAgentTaskState,
  ActiveNonAgentTaskState,
  CliBackgroundTaskLifecycle,
} from './agentTaskState.js'

import {
  ROOT_STREAM_SCOPE,
  extractAssistantStreamTextForTitle,
  extractAssistantMessageTextForTitle,
  cliParentToolUseId,
  cliStreamScope,
  scopedToolUseId,
  extractAssistantText,
  normalizeAskUserQuestionToolResult,
  classifyRuntimeErrorCode,
  toApiRetryServerMessage,
  toStreamingFallbackServerMessage,
  extractLocalCommandOutput,
  isCompactLocalCommandOutput,
  extractLocalCommand,
  extractGoalEvent,
  looksLikeGoalCommandOutput,
  getCompactBoundaryMessage,
  isCompactSummaryMessageContent,
  extractReplayUserText,
  normalizeCliTaskNotification,
} from './cliMessageParsing.js'

import {
  resetCurrentStreamAttempt,
  streamBlockKey,
  rememberActiveBlockScope,
  forgetActiveBlockScope,
  resolveActiveBlockKey,
  pendingToolBlockKey,
  rememberToolParentUseId,
  forgetToolParentUseId,
  consumeToolParentUseId,
} from './streamBlocks.js'

import type {
  SessionStreamState,
} from './streamBlocks.js'

import { projectLiveToolResult } from '../services/toolImageMedia.js'

const settingsService = new SettingsService()

const providerService = new ProviderService()

function buildSdkWebSocketUrl(
  ws: SessionConnection,
  sessionId: string,
): string {
  const url = new URL(`ws://${ws.data.serverHost}:${ws.data.serverPort}/sdk/${sessionId}`)
  url.searchParams.set('token', crypto.randomUUID())
  return url.toString()
}

export type SessionSlashCommand = {
  name: string
  description: string
  argumentHint?: string
}

const sessionSlashCommands = new Map<string, SessionSlashCommand[]>()

const PENDING_PERMISSION_DISCONNECT_CLEANUP_MS = 31 * 60_000

const BACKGROUND_TASK_DISCONNECT_MAX_MS = 31 * 60_000

const SDK_SOCKET_REJECTED_CLOSE_CODE = 4003

const sessionCleanupTimers = new Map<string, ReturnType<typeof setTimeout>>()

const startupDeferredDisconnectCleanups = new Map<string, object>()

const backgroundTaskCleanupTimers = new Map<string, ReturnType<typeof setTimeout>>()

const sessionDisconnectWatchers = new Map<string, () => void>()

const sessionStopRequested = new Set<string>()

const sessionTitleState = new Map<string, {
  userMessageCount: number
  hasCustomTitle: boolean
  hasExistingTranscript: boolean
  persistTitleSource: boolean
  firstUserMessage: string
  completedTurns: TitleConversationTurn[]
  activeTurn?: TitleConversationTurn & { count: number }
  startedGenerationKeys: Set<string>
  pendingSaves: Set<Promise<boolean>>
  generationSeq: number
}>()

type RuntimeOverride = RuntimeModes & {
  providerId: string | null
  modelId: string
  preserveProvider?: boolean
  /** Exact source kind when known. Older unmarked records leave it undefined. */
  requireAccount?: boolean
  /** Server-only snapshot of the account that owns this selection. */
  providerBinding?: string
  /** Local session metadata, stable across host restarts. */
  runtimeAccountRevision?: string
  effort?: string
  requestedConfig?: RuntimeConfig
  approvedPlan?: boolean
}

const strictCollaborationRuntimeSessions = new Set<string>()

export type ScheduledTaskDispatch = {
  isCurrent(): boolean
  /** A detached writer can report an exit diagnostic without a terminal CLI result. */
  readonly exitedWithoutResult?: boolean
  completed: Promise<Record<string, any> | undefined>
}

type TurnDelivery = {
  messageId: string
  sourceSessionId?: string
  scheduledTask?: ScheduledTaskMetadata
  scheduledResult?: boolean
  canSend?: () => boolean
  beforeSend?: () => Promise<boolean>
  signal?: AbortSignal
  onDispatch?: (turn: ScheduledTaskDispatch) => void
}

type ActiveUserTurnState = {
  cliInput?: { sender: SessionConnection; clientMessageId: string; superseded?: boolean }
  cliInputReplayed?: boolean
  runtimeHost?: RuntimeHost
  localController?: AbortController
  guideQueue?: Promise<void>
  steer?: (message: RuntimeInputMessage, historyText: string) => Promise<void>
  powerCompletionRecorded?: boolean
  admissionPending?: boolean
  inboxDelivery?: boolean
  /** Set only by the host after a confirmed plan restart. */
  planExecution?: true
  nativeDispatch?: 'writing' | 'stopped' | 'started'
  messageSent: boolean
  /** Detect a runtime transition that starts and finishes during a provider read. */
  runtimeRevision?: number
  /** A queued body must not lose its account guard when the socket closes. */
  runtimeRegistration?: symbol
  collaborationAck?: 'queued' | 'consumed'
  sendStarted?: boolean
  interruptBoundaryPending?: boolean | 'lead-only'
  waitingAfterEarlierResult?: boolean
  replacementAfterStop?: boolean
  expectedReplayUuid?: string
  scheduledTask?: ScheduledTaskMetadata
  scheduledResult?: boolean
  scheduledDelivery?: {
    owner: ScheduledTaskProcess
    started: boolean
    consumed: boolean
    exitFailure?: Record<string, any>
    finish(message?: Record<string, any>): void
  }
  expectedLocalCommand?: NonNullable<ReturnType<typeof parseSlashCommand>>
  cancelled?: boolean
}

const runtimeOverrides = new Map<string, RuntimeOverride>()

const rejectedRuntimeConfigs = new Map<string, string>()

const activeUserTurns = new SessionTurnOwnership<ActiveUserTurnState>()

const activeCliRuns = new Set<string>()

type ExecutingInput = { replyUuids: string[]; consumedTurnUuid?: string; explicitBatch?: boolean }

const executingInputUuids = new Map<string, ExecutingInput>()

const resultInputs = new WeakMap<object, { sessionId: string; input?: ExecutingInput }>()

type ImReplyReceipt = Extract<ServerMessage, { type: 'input_committed' }>

const imReplyReceipts = new Map<string, Map<string, { owner: string; message: ImReplyReceipt }>>()

const MAX_IM_REPLY_RECEIPTS_PER_SESSION = 256

const cliRunsAwaitingBackgroundTasks = new Set<string>()

const pendingInterruptedTurnResults = new Map<string, number>()

const interruptedTurnResultMessages = new WeakMap<object, string>()

const scheduledTurnResults = new WeakMap<object, {
  sessionId: string
  metadata: ScheduledTaskMetadata
  scheduledResult?: boolean
}>()

const sessionClearInProgress = new Set<string>()
const sessionRewinds = new Set<string>()

// Legacy clients select accounts without request IDs. Their choice still
// belongs to the requesting socket, even when a peer receives the same snapshot.
type RuntimeRequest = { requester: SessionConnection; registration: symbol | undefined; id?: string }
// Null blocks a socket whose choice failed or was superseded before confirmation.
const confirmedRuntimeRequests = new WeakMap<SessionConnection, {
  id?: string
  version: number
  runtime: RuntimeOverride
} | null>()
// A passive reconnect error is not a rejected selection. Only a new request
// on the socket that attempted this exact account change can confirm it.
type AccountRevisionConflict = { providerId: string; saved: string; replacement: string }
const rejectedAccountRequests = new WeakMap<SessionConnection, AccountRevisionConflict & { requestId?: string }>()
const deferredRuntimeRestarts = new Map<string, {
  runtime: RuntimeOverride
  liveOwner?: RuntimeOverride
  request?: RuntimeRequest
  waitForInput?: boolean
  queued?: boolean
}>()

const cliRuntimeOverrides = new Map<string, ClaudeCodeRuntimeId>()

const deferredCliRuntimeRestarts = new Map<string, { runtimeId: ClaudeCodeRuntimeId; requester: SessionConnection }>()

const rejectedCliRuntimeConfigs = new Map<string, string>()

const ANTIGRAVITY_OPEN_FAILED = 'Antigravity could not open the selected session.'
const NATIVE_AGENT_NAME = `${PRODUCT_NAME} built-in Agent`
const NATIVE_OPEN_FAILED = `${NATIVE_AGENT_NAME} could not open the selected session.`

const deferredPermissionModes = new Map<string, PermissionMode>()

export type SessionChatActivityState =
  | 'waiting'
  | 'failed'
  | 'review'
  | 'running'
  | 'idle'

const terminalSessionChatStates = new Map<string, 'failed'>()

const legacyQueuedSessionChats = new Set<string>()

const interruptedSessionChats = new Set<string>()

function beginSessionChatActivity(sessionId: string, scheduledResult = false): void {
  powerActivityClock.changed()
  mobileActivityClock.start(sessionId, scheduledResult)
  terminalSessionChatStates.delete(sessionId)
  legacyQueuedSessionChats.delete(sessionId)
  interruptedSessionChats.delete(sessionId)
}

function failSessionChatActivity(sessionId: string): void {
  powerActivityClock.changed()
  mobileActivityClock.finish(sessionId)
  legacyQueuedSessionChats.delete(sessionId)
  interruptedSessionChats.delete(sessionId)
  terminalSessionChatStates.set(sessionId, 'failed')
}

function settleSessionChatActivity(sessionId: string, cliMsg: any): void {
  if (cliMsg?.type !== 'result' || isAgentRunMessageFrame(cliMsg)) return
  const turn = activeUserTurns.get(sessionId)
  const unsettled = turn ? !turn.powerCompletionRecorded : legacyQueuedSessionChats.has(sessionId)
  if (unsettled) {
    if (turn) turn.powerCompletionRecorded = true
    if (!turn?.cancelled && !interruptedSessionChats.has(sessionId) && cliMsg.is_error === false
      && (!cliMsg.subtype || cliMsg.subtype === 'success')) powerActivityClock.completed()
    else powerActivityClock.changed()
  }
  mobileActivityClock.finish(sessionId)

  legacyQueuedSessionChats.delete(sessionId)
  if (interruptedSessionChats.has(sessionId)) {
    terminalSessionChatStates.delete(sessionId)
    return
  }
  if (cliMsg.is_error) {
    terminalSessionChatStates.set(sessionId, 'failed')
    return
  }

  // A successful result is complete. Keeping the tab open does not imply that
  // the user has an outstanding review action.
  terminalSessionChatStates.delete(sessionId)
}

function trackCliBackgroundTaskLifecycle(
  sessionId: string,
  cliMsg: any,
): CliBackgroundTaskLifecycle | null {
  const rawTaskId = cliMsg?.type === 'system' && typeof cliMsg.task_id === 'string'
    ? cliMsg.task_id.trim()
    : ''
  if (rawTaskId && authoritativeStoppedTaskIds.get(sessionId)?.has(rawTaskId)) {
    // The lifecycle parser intentionally ignores progress and tool-activity
    // messages. Check the raw task id first so no late task-scoped event can
    // revive an Agent after its durable stopped bookend has been published.
    return {
      taskId: rawTaskId,
      running: false,
      status: 'stopped',
      suppressForward: true,
    }
  }

  const lifecycle = getCliBackgroundTaskLifecycle(cliMsg)
  if (!lifecycle) return null

  const existingNonAgentTask = activeNonAgentTasks.get(sessionId)?.get(lifecycle.taskId)
  if (existingNonAgentTask?.localStopConfirmed) {
    void emitAuthoritativeNonAgentStopped(sessionId, existingNonAgentTask)
    return { ...lifecycle, running: false, status: 'stopped', suppressForward: true }
  }

  const existingAgentTask = activeAgentTasks.get(sessionId)?.get(lifecycle.taskId)
  if (
    lifecycle.running &&
    existingAgentTask?.stopIntent &&
    existingAgentTask.localStopConfirmed
  ) {
    // Once the local task has acknowledged Stop, any queued start/progress
    // event is stale. Do not let it revive Activity or cancel idle cleanup
    // while strict archive/bookend finalization is being retried.
    return {
      ...lifecycle,
      running: false,
      status: 'stopped',
      suppressForward: true,
    }
  }

  if (lifecycle.running) {
    let taskIds = activeBackgroundTaskIds.get(sessionId)
    if (!taskIds) {
      taskIds = new Set()
      activeBackgroundTaskIds.set(sessionId, taskIds)
    }
    if (!taskIds.has(lifecycle.taskId)) powerActivityClock.changed()
    taskIds.add(lifecycle.taskId)
    if (isAgentTaskType(lifecycle.taskType)) {
      let sessionAgentTasks = activeAgentTasks.get(sessionId)
      if (!sessionAgentTasks) {
        sessionAgentTasks = new Map()
        activeAgentTasks.set(sessionId, sessionAgentTasks)
      }
      const existing = sessionAgentTasks.get(lifecycle.taskId)
      if (existing) {
        existing.toolUseId = lifecycle.toolUseId ?? existing.toolUseId
        if (lifecycle.remoteSessionId) existing.remoteSessionId = lifecycle.remoteSessionId
        if (lifecycle.description) existing.description = lifecycle.description
        if (lifecycle.ownerAgentId) existing.ownerAgentId = lifecycle.ownerAgentId
      } else {
        sessionAgentTasks.set(lifecycle.taskId, {
          taskId: lifecycle.taskId,
          taskType: lifecycle.taskType,
          toolUseId: lifecycle.toolUseId ?? lifecycle.taskId,
          ...(lifecycle.remoteSessionId
            ? { remoteSessionId: lifecycle.remoteSessionId }
            : {}),
          ...(lifecycle.description ? { description: lifecycle.description } : {}),
          ...(lifecycle.ownerAgentId ? { ownerAgentId: lifecycle.ownerAgentId } : {}),
          stopIntent: false,
          stopRequested: false,
          localStopConfirmed: false,
          bookendPending: false,
          finalizationRetryCount: 0,
        })
      }
    } else {
      let sessionNonAgentTasks = activeNonAgentTasks.get(sessionId)
      if (!sessionNonAgentTasks) {
        sessionNonAgentTasks = new Map()
        activeNonAgentTasks.set(sessionId, sessionNonAgentTasks)
      }
      const existing = sessionNonAgentTasks.get(lifecycle.taskId)
      if (existing) {
        existing.toolUseId = lifecycle.toolUseId ?? existing.toolUseId
        if (lifecycle.taskType) existing.taskType = lifecycle.taskType
        if (lifecycle.description) existing.description = lifecycle.description
        if (lifecycle.ownerAgentId) existing.ownerAgentId = lifecycle.ownerAgentId
      } else {
        sessionNonAgentTasks.set(lifecycle.taskId, {
          taskId: lifecycle.taskId,
          ...(lifecycle.taskType ? { taskType: lifecycle.taskType } : {}),
          toolUseId: lifecycle.toolUseId ?? lifecycle.taskId,
          ...(lifecycle.description ? { description: lifecycle.description } : {}),
          ...(lifecycle.ownerAgentId ? { ownerAgentId: lifecycle.ownerAgentId } : {}),
        })
      }
    }
    return lifecycle
  }

  const sessionAgentTasks = activeAgentTasks.get(sessionId)
  const agentTask = sessionAgentTasks?.get(lifecycle.taskId)
  if (agentTask?.stopIntent) {
    // A terminal event proves the local Agent process/poller has stopped. Turn
    // it into the same durable synthetic bookend used by the control response
    // so a renderer that disconnected during Stop can reconcile from history.
    // Remote Agents additionally remain gated on strict archive confirmation.
    agentTask.localStopConfirmed = true
    void emitAuthoritativeAgentStopped(sessionId, agentTask)
    return { ...lifecycle, suppressForward: true }
  }

  if (existingNonAgentTask?.stopRequested) {
    existingNonAgentTask.localStopConfirmed = true
    void emitAuthoritativeNonAgentStopped(sessionId, existingNonAgentTask)
    return { ...lifecycle, suppressForward: true }
  }
  if (activeBackgroundTaskIds.get(sessionId)?.has(lifecycle.taskId)) {
    if (lifecycle.status === 'completed') powerActivityClock.completed()
    else powerActivityClock.changed()
  }
  untrackCliBackgroundTask(sessionId, lifecycle.taskId)
  return lifecycle
}

function projectUserReplay(cliMsg: any): Extract<ServerMessage, { type: 'user_message_replay' }> | undefined {
  if (cliMsg.isSynthetic === true) return
  const text = extractReplayUserText(cliMsg)
  if (!text) return
  const type = 'user_message_replay' as const
  const identity = typeof cliMsg.uuid === 'string' ? { type, messageUuid: cliMsg.uuid } : { type }
  const scheduledTask = readScheduledTaskMetadata(cliMsg.scheduledTask)
  if (scheduledTask) return { ...identity, content: String(scheduledTaskDisplayText(text)), scheduledTask }
  if (isShutdownTeamPrompt(cliMsg.message?.content) || isTeamLeadNotice(cliMsg.message?.content)) return
  const envelope = parseSessionCollaborationEnvelope(text)
  if (envelope) return {
    ...identity, content: envelope.text,
    collaboration: { sourceSessionId: envelope.senderSessionId, messageId: envelope.messageId },
  }
  if (!cliMsg.isMeta) {
    const expertise = parseExpertiseSelection(cliMsg.expertise)
    const metadata = getCommandMetadata(cliMsg.message?.content, splitSessionReferenceContext)
    if (metadata) {
      const selected = cliMsg.message.role === 'user' && !cliMsg.parent_tool_use_id &&
        !cliMsg.isVirtual && !cliMsg.isSidechain && !cliMsg.scheduledTask && !cliMsg.tool_use_result &&
        (cliMsg.origin === undefined || cliMsg.origin?.kind === 'human') &&
        readStoredPromptCommand(cliMsg.message.content, cliMsg)
      return {
        ...identity, content: metadata.displayText,
        ...(expertise && { expertise }),
        ...(metadata.sessionReferences.length && { sessionReferences: metadata.sessionReferences }),
        ...(selected && { promptCommand: { xml: metadata.rawText, ...selected } }),
      }
    }
    return { ...identity, ...splitSessionReferenceContext(text), ...(expertise && { expertise }) }
  }
}

function inputTurnUuids(cliMsg: any): string[] | undefined {
  if (cliMsg?.type === 'system' && cliMsg.subtype === 'input_turn_start' &&
      Array.isArray(cliMsg.message_uuids) && cliMsg.message_uuids.every((id: unknown) => typeof id === 'string')) {
    return cliMsg.message_uuids
  }
}

function getResultInput(sessionId: string, result: object): ExecutingInput | undefined {
  const recorded = resultInputs.get(result)
  if (recorded?.sessionId === sessionId) return recorded.input
  // Client forwarding and turn completion can run in either order on reconnect.
  const input = executingInputUuids.get(sessionId)
  resultInputs.set(result, { sessionId, input })
  return input
}

function isRuntimeExitResult(sessionId: string, cliMsg: any): boolean {
  // ConversationService removes the exited process before publishing its terminal result.
  return cliMsg?.type === 'result' && cliMsg.is_error === true && !conversationService.hasSession(sessionId)
}

function forgetRuntimeInput(sessionId: string): void {
  executingInputUuids.delete(sessionId)
  imReplyReceipts.delete(sessionId)
}

function belongsToEarlierInput(sessionId: string, turn: ActiveUserTurnState, cliMsg?: any): boolean {
  if (!turn.expectedReplayUuid || isRuntimeExitResult(sessionId, cliMsg)) return false
  const input = cliMsg?.type === 'result' ? getResultInput(sessionId, cliMsg) : executingInputUuids.get(sessionId)
  if (!input || input.consumedTurnUuid === turn.expectedReplayUuid ||
    input.replyUuids.includes(turn.expectedReplayUuid)) return false
  // A legacy guide can change the reply target without proving a queued control turn is separate.
  if (!input.explicitBatch && !turn.cancelled && (turn.collaborationAck || turn.scheduledTask)) return false
  return true
}

function trackInputBatch(sessionId: string, replyUuids: string[], explicitBatch = false): void {
  const previous = executingInputUuids.get(sessionId)
  if (previous?.replyUuids === replyUuids && (!explicitBatch || previous.explicitBatch)) return
  for (const id of previous?.replyUuids ?? []) {
    if (!replyUuids.includes(id)) retireImReplyReceipt(sessionId, id)
  }
  // A held result can still settle the active turn after an intervening batch.
  const uuid = activeUserTurns.get(sessionId)?.expectedReplayUuid
  const consumedTurnUuid = uuid && (previous?.consumedTurnUuid === uuid || previous?.replyUuids.includes(uuid))
    ? uuid : undefined
  executingInputUuids.set(sessionId, { replyUuids, consumedTurnUuid, explicitBatch: explicitBatch || previous?.explicitBatch })
}

function trackCliRunState(sessionId: string, cliMsg: any): 'running' | 'idle' | null {
  const uuids = inputTurnUuids(cliMsg)
  if (uuids || (cliMsg?.type === 'user' && cliMsg.isReplay === true)) {
    acknowledgeActiveTurnReplay(sessionId, cliMsg)
    if (uuids) {
      trackInputBatch(sessionId, uuids, true)
    } else if (!shouldSuppressCliOutputDuringStop(sessionId, cliMsg, null)) {
      const replay = projectUserReplay(cliMsg)
      const current = executingInputUuids.get(sessionId)
      if (replay && !current?.replyUuids.includes(replay.messageUuid ?? '')) {
        if (replay.messageUuid || current?.explicitBatch || current?.consumedTurnUuid) {
          trackInputBatch(sessionId, replay.messageUuid ? [replay.messageUuid] : [])
        } else {
          executingInputUuids.delete(sessionId)
          for (const id of current?.replyUuids ?? []) retireImReplyReceipt(sessionId, id)
        }
      }
    }
  } else if (cliMsg?.type === 'system' && cliMsg.subtype === 'session_message_receipt') {
    const turn = activeUserTurns.get(sessionId)
    if (turn?.expectedReplayUuid && matchesActiveTurnReplay(turn, cliMsg)) {
      // The CLI can consume an inbox prompt during a tool call in another batch.
      const uuid = turn.expectedReplayUuid
      const input = executingInputUuids.get(sessionId)
      if (input?.consumedTurnUuid !== uuid) {
        executingInputUuids.set(sessionId, { ...input, replyUuids: input?.replyUuids ?? [], consumedTurnUuid: uuid })
      }
    }
  } else if (cliMsg?.type === 'result') {
    const input = getResultInput(sessionId, cliMsg)
    if (input && executingInputUuids.get(sessionId) === input) {
      executingInputUuids.delete(sessionId)
      for (const id of input.replyUuids) retireImReplyReceipt(sessionId, id)
    }
  }
  if (cliMsg?.type === 'result' && legacyQueuedSessionChats.has(sessionId)) settleSessionChatActivity(sessionId, cliMsg)
  if (isRuntimeExitResult(sessionId, cliMsg)) {
    forgetRuntimeInput(sessionId)
    pendingInterruptedTurnResults.delete(sessionId)
    activeCliRuns.delete(sessionId)
    cliRunsAwaitingBackgroundTasks.delete(sessionId)
    return 'idle'
  }
  trackCliRunForegroundBoundary(sessionId, cliMsg)
  if (cliMsg?.type !== 'system' || cliMsg.subtype !== 'session_state_changed') {
    return null
  }
  if (cliMsg.state === 'running') {
    if (!activeCliRuns.has(sessionId)) powerActivityClock.changed()
    activeCliRuns.add(sessionId)
    resumeCliRunForeground(sessionId)
    return 'running'
  }
  if (cliMsg.state === 'idle') {
    executingInputUuids.delete(sessionId)
    if (activeCliRuns.has(sessionId)) powerActivityClock.changed()
    activeCliRuns.delete(sessionId)
    cliRunsAwaitingBackgroundTasks.delete(sessionId)
    return 'idle'
  }
  return null
}

function trackCliRunForegroundBoundary(sessionId: string, cliMsg: any): void {
  if (cliMsg?.type === 'result') {
    if (activeCliRuns.has(sessionId)) cliRunsAwaitingBackgroundTasks.add(sessionId)
    return
  }
  if (isRootModelActivity(cliMsg)) resumeCliRunForeground(sessionId)
}

function isRootModelActivity(cliMsg: any): boolean {
  if (cliMsg?.type === 'system') return cliMsg.subtype === 'init'
  return (cliMsg?.type === 'assistant' || cliMsg?.type === 'stream_event') &&
    cliParentToolUseId(cliMsg) === undefined
}

function resumeCliRunForeground(sessionId: string): void {
  if (!cliRunsAwaitingBackgroundTasks.delete(sessionId)) return
  clearBackgroundTaskDisconnectCeiling(sessionId)
}

function endReplacedCliRun(sessionId: string): void {
  forgetRuntimeInput(sessionId)
  pendingInterruptedTurnResults.delete(sessionId)
  const turn = activeUserTurns.get(sessionId)
  if (turn?.messageSent) clearActiveUserTurn(sessionId, turn)
  cliRunsAwaitingBackgroundTasks.delete(sessionId)
  if (!activeCliRuns.delete(sessionId)) return
  sendToSession(sessionId, {
    type: 'system_notification',
    subtype: 'session_state_changed',
    data: { type: 'system', subtype: 'session_state_changed', state: 'idle' },
  })
}

function hasActiveCliRun(sessionId: string): boolean {
  return activeCliRuns.has(sessionId)
}

function hasActiveSessionWork(sessionId: string, stoppedTurn?: ActiveUserTurnState): boolean {
  // A targeted Stop is acknowledged before its CLI reports the final result.
  // Only this cancelled turn can be drained by the corresponding rewind.
  const stopping = stoppedTurn?.cancelled && interruptedSessionChats.has(sessionId) &&
    activeUserTurns.get(sessionId) === stoppedTurn
  return (!stopping && (hasPendingOrActiveUserTurn(sessionId) || hasActiveCliRun(sessionId))) ||
    hasActiveBackgroundTasks(sessionId) ||
    // An idle lead still owns a working team; reaping it after the renderer
    // disconnects (sleep, reload) would strand every member mid-task.
    hasActiveTeamWorkForParent(sessionId)
}

export function assertSessionCanArchive(sessionId: string): void {
  if (hasActiveSessionWork(sessionId) || getSessionChatActivityState(sessionId) === 'waiting' || legacyQueuedSessionChats.has(sessionId)) {
    throw new ApiError(409, 'Wait for this session to finish before archiving it', 'SESSION_ACTIVE')
  }
}

export function assertSessionCanDiscardPlaceholder(sessionId: string): void {
  assertSessionCanArchive(sessionId)
  if (hasActiveClients(sessionId) || runtimeTransitionPromises.has(sessionId) ||
      sessionStartupPromises.has(sessionId) || sessionClearInProgress.has(sessionId) ||
      (conversationService.hasSession(sessionId) && !prewarmedSessions.has(sessionId))) {
    throw ApiError.conflict('Session is in use')
  }
}

function hasPendingSessionApprovals(sessionId: string): boolean {
  return Boolean(
    (activeUserTurns.get(sessionId)?.runtimeHost ?? engineOutputs.get(sessionId)?.host)?.pendingApprovals(sessionId).length ||
    conversationService.getPendingPermissionRequests(sessionId).length > 0 ||
    computerUseApprovalService.getPendingRequests(sessionId).length > 0
  )
}

// Rewind drains the whole CLI. Reserve the idle session before that first
// await, so another connection cannot start a replacement under the drain.
export async function withSessionRewind<T>(
  sessionId: string,
  stoppedTurnId: string | undefined,
  run: (assertIdle: () => void) => Promise<T>,
  options?: { trimConversation: boolean },
): Promise<T> {
  if (sessionRewinds.has(sessionId)) throw ApiError.conflict('A rewind is already in progress.')
  const stoppedTurn = stoppedTurnId && stoppedTurnId === currentStopTurnId(sessionId)
    ? activeUserTurns.get(sessionId)
    : undefined
  const assertIdle = () => {
    if (hasActiveSessionWork(sessionId, stoppedTurn) || hasPendingSessionApprovals(sessionId) ||
        legacyQueuedSessionChats.has(sessionId) || sessionClearInProgress.has(sessionId) ||
        hasUnsettledApprovalTransition(sessionId) || runtimeTransitionPromises.has(sessionId)) {
      throw ApiError.conflict('The session is active. Wait for it to finish and review the turn again.')
    }
  }
  assertIdle()
  sessionRewinds.add(sessionId)
  try {
    const titleState = sessionTitleState.get(sessionId)
    // Only join local saves already in progress. A model may still be
    // generating a title long after its source conversation is trimmed.
    if (titleState?.pendingSaves.size) {
      await Promise.allSettled(titleState.pendingSaves)
      assertIdle()
    }
    const result = await run(assertIdle)
    if (options?.trimConversation && sessionTitleState.get(sessionId) === titleState) {
      sessionTitleState.delete(sessionId)
    }
    // A drained CLI can exit without result or idle. Retire only the owner
    // captured before the drain, keeping the Stop fence for late output.
    if (stoppedTurn?.cancelled && stoppedTurn.messageSent && !stoppedTurn.runtimeHost &&
        activeUserTurns.get(sessionId) === stoppedTurn && !conversationService.hasSession(sessionId)) {
      mobileActivityClock.finish(sessionId)
      endReplacedCliRun(sessionId)
      scheduleDisconnectedSessionCleanupIfIdle(sessionId)
    }
    return result
  } finally {
    sessionRewinds.delete(sessionId)
  }
}

export function getSessionChatActivityState(sessionId: string): SessionChatActivityState {
  // An explicit stop wins over permission queues that the CLI has not emitted
  // cancellation events for yet. Otherwise the stopped pet would remain stuck
  // in waiting until that asynchronous cleanup arrived.
  if (interruptedSessionChats.has(sessionId)) return 'idle'
  if (hasPendingSessionApprovals(sessionId)) return 'waiting'
  if (
    activeUserTurns.has(sessionId) ||
    hasActiveCliRun(sessionId) ||
    hasActiveBackgroundTasks(sessionId)
  ) return 'running'
  return terminalSessionChatStates.get(sessionId)
    ?? (legacyQueuedSessionChats.has(sessionId) ? 'running' : 'idle')
}

export type LiveSessionActivity = {
  id: string
  activityState: Extract<SessionChatActivityState, 'running' | 'waiting'>
}

export function hasSessionPowerActivity(): boolean {
  if (conversationService.hasPendingTeamStops() || conversationService.hasPromptSuggestionPowerActivity()) return true
  const ids = new Set([
    ...conversationService.getActiveSessions(), ...activeUserTurns.keys(),
    ...activeCliRuns, ...legacyQueuedSessionChats, ...activeBackgroundTaskIds.keys(),
    ...computerUseApprovalService.getPendingSessionIds(),
    ...runtimeTransitionPromises.keys(), ...sessionStartupPromises.keys(), ...sessionClearInProgress,
  ])
  for (const id of ids) {
    if (activeUserTurns.has(id) || activeCliRuns.has(id) || legacyQueuedSessionChats.has(id)
      || runtimeTransitionPromises.has(id) || sessionStartupPromises.has(id) || sessionClearInProgress.has(id)
      || hasActiveBackgroundTasks(id)
      || conversationService.getPendingPermissionRequests(id).length > 0
      || computerUseApprovalService.getPendingRequests(id).length > 0) return true
  }
  return false
}

export function listLiveSessionActivity(options: { includeTeamWorkers?: boolean } = {}): LiveSessionActivity[] {
  const ids = new Set<string>([
    ...conversationService.getActiveSessions(),
    ...activeUserTurns.keys(),
    ...activeCliRuns,
    ...legacyQueuedSessionChats,
    // Independent workers can keep working after their lead CLI exits.
    ...(options.includeTeamWorkers ? listTeamPlanRuntimeParentIds() : []),
  ])
  const live: LiveSessionActivity[] = []
  for (const id of ids) {
    // Power management must see workers even when their lead's turn is idle.
    // The phone/pet projection still hides them by default.
    if (!options.includeTeamWorkers && conversationService.isTeamWorkerSession(id)) continue
    const activityState = getSessionChatActivityState(id)
    if (activityState === 'running' || activityState === 'waiting') {
      live.push({ id, activityState })
    } else if (options.includeTeamWorkers && hasActiveTeamWorkForParent(id)) {
      // TeamPlanRuntime starts workers outside this handler's turn observer.
      // Its own lifecycle also covers automatic continuation between turns.
      live.push({ id, activityState: 'running' })
    }
  }
  return live
}

function sessionActivityIds() {
  return new Set([
    ...conversationService.getActiveSessions(), ...activeUserTurns.keys(),
    ...activeCliRuns, ...legacyQueuedSessionChats, ...terminalSessionChatStates.keys(),
    ...activeAgentTasks.keys(), ...activeNonAgentTasks.keys(),
  ])
}

/** The desktop only offers decisions with a corresponding chat card. */
export function listSessionAttention(): SessionAttention[] {
  const ids = sessionActivityIds()
  for (const id of engineOutputs.keys()) ids.add(id)
  for (const id of listTeamPlanRuntimeParentIds()) ids.add(id)
  const rows: SessionAttention[] = []
  for (const id of ids) {
    if (isSideChatId(id) || conversationService.isTeamWorkerSession(id) || isSessionTurnStopped(id)) continue
    const decisions = new Map<string, ReturnType<typeof permissionDecision>>()
    const seen = new Set<string>()
    const add = (decision: ReturnType<typeof permissionDecision>, attributable = true) => {
      if (attributable && !seen.has(decision.requestId)) decisions.set(decision.requestId, decision)
      else decisions.delete(decision.requestId)
      seen.add(decision.requestId)
    }
    // Child permissions are already relayed through this lead. An ambiguous
    // request can stay ambiguous even after the other worker disconnects.
    for (const request of conversationService.getPendingPermissionRequests(id, true)) {
      const tool = conversationService.getPendingPermissionToolName(id, request.requestId, request.requestInstanceId)
      add(permissionDecision(request), tool === request.toolName)
    }
    const host = activeUserTurns.get(id)?.runtimeHost ?? engineOutputs.get(id)?.host
    for (const { event, turnId } of host?.pendingApprovals(id) ?? []) {
      const message = runtimePermissionMessage(event, turnId)
      if (message?.type === 'permission_request') add(permissionDecision(message))
    }
    const complete = decisions.size === seen.size
    const waiting = seen.size > 0
    const running = activeUserTurns.has(id) || hasActiveCliRun(id) || hasActiveBackgroundTasks(id) ||
      legacyQueuedSessionChats.has(id) || hasActiveTeamWorkForParent(id)
    if (!waiting && !running && !terminalSessionChatStates.has(id)) continue
    const timing = getMobileActivityTiming(id)
    rows.push({
      id,
      activityState: waiting ? 'waiting' : running ? 'running' : 'failed',
      ...(timing && { startedAt: timing.startedAt }),
      decisions: [...decisions.values()],
      complete,
    })
  }
  return rows
}

export function listMobileSessionActivity() {
  const ids = sessionActivityIds()
  return [...ids].filter(id => !conversationService.isTeamWorkerSession(id)).map(id => {
    const activityState = getSessionChatActivityState(id)
    const request = activityState === 'waiting' ? conversationService.getPendingPermissionRequests(id, true)[0] : undefined
    const pending = activityState === 'waiting'
      ? (activeUserTurns.get(id)?.runtimeHost ?? engineOutputs.get(id)?.host)?.pendingApprovals(id)[0] : undefined
    const computerUse = activityState === 'waiting' ? computerUseApprovalService.getPendingRequests(id)[0] : undefined
    const timing = getMobileActivityTiming(id)
    const questions = request?.toolName === 'AskUserQuestion' ? request.input.questions : undefined
    const firstQuestion = Array.isArray(questions) ? questions[0] : undefined
    const text = request?.toolName === 'Bash' ? request.input.command : firstQuestion && typeof firstQuestion === 'object' ? firstQuestion.question : undefined
    // Project only the visible decision text; never serialize arbitrary tool input.
    const preview = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim().slice(0, 200) : ''
    return {
      id, activityState, ...timing,
      // Only a turn still in flight can stall; a finished turn kept "running" by a
      // background task has no further output to wait for.
      ...(timing ? { stalled: activityState === 'running' && timing.completedAt === undefined && Date.now() - timing.lastProgressAt >= 300000 } : {}),
      ...(request ? {
        requestId: request.requestId,
        ...(request.requestInstanceId && { requestInstanceId: request.requestInstanceId }),
        toolName: request.toolName,
        preview: preview || (request.toolName === 'AskUserQuestion' ? '等待你回答问题' : request.toolName === 'ExitPlanMode' ? '计划等待确认' : '等待工具权限确认'),
        ...(request.autoAnswerDeadline !== undefined ? { autoAnswerDeadline: request.autoAnswerDeadline } : {}),
      } : pending ? {
        requestId: runtimeRequestId(pending.turnId, pending.event.request.requestId),
        toolName: pending.event.request.form ? 'AskUserQuestion' : pending.event.request.tool?.name ?? 'RuntimeTool',
        preview: (pending.event.request.form?.questions[0]?.question || pending.event.request.title).slice(0, 200),
      } : computerUse ? { requestId: computerUse.requestId, toolName: 'ComputerUse', preview: '等待电脑操作权限确认' } : {}),
    }
  })
}

export function markSessionChatQueued(sessionId: string): void {
  beginSessionChatActivity(sessionId)
  legacyQueuedSessionChats.add(sessionId)
}

export function clearLegacySessionChatState(sessionId: string): void {
  legacyQueuedSessionChats.delete(sessionId)
  terminalSessionChatStates.delete(sessionId)
  interruptedSessionChats.delete(sessionId)
}

const validPermissionModes = new Set<PermissionMode>([
  'default',
  'acceptEdits',
  'plan',
  'bypassPermissions',
  'dontAsk',
  'auto',
])

function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === 'string' && validPermissionModes.has(value as PermissionMode)
}

const runtimeTransitionPromises = new Map<string, Promise<void>>()
// A marker belongs to the session, even if the last socket disconnects or
// another transition queues behind it. Only a marker at the tail can be joined.
const legacyAccountWrites = new Map<string, { write: Promise<void>; runtime: RuntimeOverride }>()

function hasRuntimeChange(sessionId: string) {
  const pending = runtimeTransitionPromises.get(sessionId)
  return !!pending && legacyAccountWrites.get(sessionId)?.write !== pending
}

type SideChatStartup = ReturnType<typeof captureSideChatStartup>

// A withdrawn control or stopped side input can finish before spawn. Only
// another live input may take over from a stopped side chat startup.
type SessionStartup = Promise<void | { skipped: true; error?: unknown; stoppedInput?: AbortSignal }>
const sessionStartupPromises = new Map<string, SessionStartup>()
// Overlapping reads, queued changes and restarts share the same session.
// Only terminal cleanup retires them. A client disconnect leaves accepted work live.
const runtimeOperations = new Map<string, { pending: number }>()

function holdRuntimeSession(sessionId: string) {
  const owner = runtimeOperations.get(sessionId) ?? { pending: 0 }
  runtimeOperations.set(sessionId, owner)
  owner.pending++
  const current = () => runtimeOperations.get(sessionId) === owner
  return {
    current,
    release() {
      owner.pending--
      if (!owner.pending && current()) runtimeOperations.delete(sessionId)
    },
  }
}

const runtimeOverrideVersions = new Map<string, number>()

const sessionStartupRuntimeVersions = new Map<string, number>()

const lastResolvedStartupWorkDirs = new Map<string, string>()

const prewarmPendingSessions = new Set<string>()

const prewarmedSessions = new Set<string>()

const prewarmIdleTimers = new Map<string, ReturnType<typeof setTimeout>>()

const DEFAULT_PREWARM_IDLE_TIMEOUT_MS = 5 * 60_000

const VALID_CLAUDE_EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

type CliStartupReason = 'user_message' | 'prewarm_session' | 'inbox'

async function sendRepositoryStartupStatus(
  ws: SessionConnection,
  sessionId: string,
  reason: CliStartupReason,
): Promise<void> {
  if (reason !== 'user_message') return

  const launchInfo = await sessionService.getSessionLaunchInfo(sessionId).catch(() => null)
  const repository = launchInfo?.repository
  if (!repository) return

  if (shouldCreateWorktreeForSessionLaunch(launchInfo)) {
    sendMessage(ws, { type: 'status', state: 'thinking', verb: 'Creating worktree' })
  }
}

export function getSlashCommands(sessionId: string): SessionSlashCommand[] {
  const snapshot = getRuntimeSnapshot(sessionId)
  if (snapshot) return snapshot.commands ?? []
  return sessionSlashCommands.get(sessionId) || []
}

export function getRuntimeSnapshot(sessionId: string) {
  const host = activeUserTurns.get(sessionId)?.runtimeHost ?? activeSessions.get(sessionId)?.values().next().value?.data.runtimeHost
  return host?.hasSession(sessionId) ? host.getSession(sessionId).snapshot : undefined
}

function usageNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function translateCliTiming(cliMsg: Record<string, unknown>): TurnTiming | undefined {
  const durationMs = usageNumber(cliMsg.duration_ms)
  const durationApiMs = usageNumber(cliMsg.duration_api_ms)
  const decodeMs = usageNumber(cliMsg.decode_ms)
  const ttftMs = usageNumber(cliMsg.ttft_ms)
  if (durationMs === 0 && durationApiMs === 0 && decodeMs === 0 && ttftMs === 0) {
    return undefined
  }
  return {
    duration_ms: durationMs,
    duration_api_ms: durationApiMs,
    ttft_ms: ttftMs,
    decode_ms: decodeMs,
  }
}

function translateCliUsage(usage: unknown): TokenUsage {
  const record = usage && typeof usage === 'object'
    ? usage as Record<string, unknown>
    : {}
  const cacheReadTokens = usageNumber(record.cache_read_input_tokens ?? record.cache_read_tokens)
  const cacheCreationTokens = usageNumber(record.cache_creation_input_tokens ?? record.cache_creation_tokens)

  return {
    input_tokens: usageNumber(record.input_tokens),
    output_tokens: usageNumber(record.output_tokens),
    ...(cacheReadTokens > 0 ? { cache_read_tokens: cacheReadTokens } : {}),
    ...(cacheCreationTokens > 0 ? { cache_creation_tokens: cacheCreationTokens } : {}),
  }
}

export type WebSocketData = {
  /** Logical open, including resumable streams. Null retires this client's frames. */
  clientRegistration?: symbol | null
  browserSessions?: BrowserSessions
  localTools?: AntigravityLocalTools
  runtimeHost?: RuntimeHost
  localRuntimeControl?: boolean
  /** Uses the same connection classification as the local preferences API. */
  localTrustedRequest?: boolean
  /** Only authenticated loopback desktop connections may start or control the native worker. */
  nativeAgentNode?: () => Promise<string | undefined>
  nativeSelectionFailed?: boolean
  /** Set by the paired-device listener after authentication. */
  remoteDeviceId?: string
  sessionId: string
  connectedAt: number
  /** `p2p` is the desktop WebRTC endpoint's relay link; index.ts routes it to the P2P broker. */
  channel: 'client' | 'sdk' | 'p2p'
  clientKind?: 'full' | 'pet'
  /** Multiple SDK owners can share a single approval card on this connection. */
  collidingPermissionIds?: Set<string>
  /** In-memory main-listener H5 grant; never inferred from query parameters. */
  h5Authorization?: string
  /** Only a machine-token authenticated local socket may take over an IM lease. */
  powerActivityLeaseAuthorized?: boolean
  /** Private receipt scope established at the machine-token authenticated upgrade. */
  replyOwner?: string
  sdkToken: string | null
  serverPort: number
  serverHost: string
  /** The client fetches tool-result images by reference (`?media=ref`). */
  mediaRefs?: boolean
  /** The client shows next-prompt suggestions in its composer (`?suggestions=1`). */
  promptSuggestions?: boolean
  /** The client opted into a resumable stream (see resumableStreams.ts). */
  resume?: import('./resumableStreams.js').ResumeRequest
  /** This socket's close must end its resumable stream (revoke, origin change, user disable). */
  terminal?: boolean
}

const activeSessions = new Map<string, Set<SessionConnection>>()

let activePetClient: SessionConnection | null = null

const clientOutputCallbacks = new Map<
  SessionConnection,
  {
    sessionId: string
    callback: (cliMsg: any) => void
  }
>()

const taskNotificationPersistence = new Map<string, Map<string, Promise<void>>>()

const sessionTranscriptEpochs = new Map<string, number>()

function validNativeUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value)
}

async function reportNativeDelivery(ws: SessionConnection, messageUuid: string, beforeDispatch = false) {
  const { sessionId } = ws.data
  if (!ws.data.nativeAgentNode || !validNativeUuid(messageUuid) || isSideChatId(sessionId)) {
    sendError(ws, 'Invalid native delivery request.', 'SESSION_ENGINE_UNAVAILABLE')
    return
  }
  let state: NativeDelivery['state'] = 'unknown'
  const turn = activeUserTurns.get(sessionId)
  const pending = turn?.expectedReplayUuid === messageUuid
  // A line may be visible before its sync completes. The owner publishes the
  // durable result to the current connections before releasing the turn.
  if (pending && (turn?.nativeDispatch === 'writing' || turn?.nativeDispatch === 'stopped')) {
    sendMessage(ws, { type: 'native_delivery', messageUuid, state })
    return
  }
  try {
    const receipt = await sessionService.getNativeDelivery(sessionId, messageUuid)
    // The reservation precedes the write. Only report it as unsent once its owner has exited.
    if (receipt && receipt.state !== 'not_sent') {
      sendMessage(ws, { type: 'native_delivery', ...receipt })
      return
    }
    if (!pending && (receipt || beforeDispatch) && activeUserTurns.get(sessionId)?.expectedReplayUuid !== messageUuid) {
      state = 'not_sent'
    }
  } catch {
    // A torn, removed or replaced transcript cannot attest to the absence of a dispatch.
  }
  sendMessage(ws, { type: 'native_delivery', messageUuid, state })
}

export const handleWebSocket = {
  // SDK user-message replay retains original images even when the provider
  // request uses uploaded file references. Ten 5 MiB images plus their envelope
  // exceed Bun's default 16 MiB frame limit and otherwise reconnect forever,
  // preventing the following result from reaching the renderer.
  maxPayloadLength: 64 * 1024 * 1024,
  open(ws: SessionConnection) {
    const { sessionId, channel, sdkToken } = ws.data

    if (channel === 'sdk') {
      if (!conversationService.authorizeSdkConnection(sessionId, sdkToken)) {
        console.warn(`[WS] Rejected SDK connection for session: ${sessionId}`)
        ws.close(SDK_SOCKET_REJECTED_CLOSE_CODE, 'Invalid SDK token')
        return
      }

      if (!conversationService.attachSdkConnection(sessionId, ws)) {
        ws.close(1011, 'SDK channel unavailable')
        return
      }
      console.log(`[WS] SDK connected for session: ${sessionId}`)
      return
    }

    if (!allowSideChatConnection(ws)) {
      ws.close(1008, 'Side chat unavailable')
      return
    }
    if (ws.data.clientKind === 'pet') {
      const previousPetClient = activePetClient
      activePetClient = ws
      if (previousPetClient && previousPetClient !== ws) {
        previousPetClient.close(1000, 'Pet session switched')
      }
    }

    console.log(`[WS] Client connected for session: ${sessionId}`)

    // Cancel pending cleanup timer if client reconnects
    const pendingTimer = sessionCleanupTimers.get(sessionId)
    if (pendingTimer) {
      clearTimeout(pendingTimer)
      sessionCleanupTimers.delete(sessionId)
    }
    startupDeferredDisconnectCleanups.delete(sessionId)
    // Cancel any "let the running turn finish, then clean up" watcher too —
    // the session is observed again (issue #764).
    cancelSessionDisconnectWatcher(sessionId)
    clearBackgroundTaskDisconnectCeiling(sessionId)

    addActiveClient(sessionId, ws)
    if (isSideChatId(sessionId)) getSideChat(sessionId)?.runtime?.onClientAttached?.()
    if (!prewarmPendingSessions.has(sessionId) && !prewarmedSessions.has(sessionId)) {
      bindClientSessionOutput(sessionId, ws)
    }

    const msg: ServerMessage = {
      type: 'connected', sessionId,
      ...(ws.data.clientKind !== 'pet' && {
        stopTurnId: currentStopTurnId(sessionId), teamStopApproval: true, inputAttemptIds: true, clearReceipts: true, runtimeRequestIds: true,
      }),
    }
    sendMessage(ws, msg)
    // The persisted transcript is authoritative for a custom title, while the
    // SQLite session-list projection can still be catching up after startup.
    // Replay the title to the connected renderer so the page header, tab, and
    // sidebar do not wait for the background reconciliation watcher.
    void sessionService.getCustomTitle(sessionId).then((title) => {
      if (!title || !activeSessions.get(sessionId)?.has(ws)) return
      sendMessage(ws, { type: 'session_title_updated', sessionId, title })
    }).catch(() => {
      // A missing or temporarily unreadable transcript must not reject the
      // WebSocket connection; the normal session-list refresh remains a fallback.
    })
    syncPermissionRequests(ws)
    void syncCliRuntime(ws)
    replayAgentStopFailures(ws, sessionId)
    for (const task of activeNonAgentTasks.get(sessionId)?.values() ?? []) {
      if (task.localStopConfirmed) void emitAuthoritativeNonAgentStopped(sessionId, task)
    }
  },

  message(ws: SessionConnection, rawMessage: string | Buffer) {
    if (ws.data.channel === 'sdk') {
      const { sessionId, sdkToken } = ws.data
      if (!conversationService.authorizeSdkConnection(sessionId, sdkToken)) {
        console.warn(`[WS] Rejected stale SDK message for session: ${sessionId}`)
        ws.close(SDK_SOCKET_REJECTED_CLOSE_CODE, 'Stale SDK token')
        return
      }
      const payload = typeof rawMessage === 'string' ? rawMessage : rawMessage.toString()
      conversationService.handleSdkPayload(sessionId, payload, {
        canAcceptPermissionRequest: (message) =>
          canAcceptPermissionRequestDuringStop(sessionId, message),
      })
      return
    }

    if (ws.data.clientRegistration === null) return
    if (!allowSideChatConnection(ws)) {
      ws.close(1008, 'Side chat unavailable')
      return
    }
    // Raising the SDK receive budget must not raise the renderer input budget.
    // The public-access gateway applies its own smaller limit before this handler.
    if (Buffer.byteLength(rawMessage) > 16 * 1024 * 1024) {
      ws.close(1009, 'Client message exceeds 16 MiB')
      return
    }

    try {
      const message = JSON.parse(
        typeof rawMessage === 'string' ? rawMessage : rawMessage.toString()
      ) as ClientMessage

      if (message.type === 'user_message' && message.clearRequestId !== undefined &&
          (message.content !== '/clear' || typeof message.clearRequestId !== 'string' ||
            !/^[\w-]{1,128}$/.test(message.clearRequestId))) {
        delete message.clearRequestId
      }
      if (message.type === 'user_message' && message.replyAnchor != null &&
          (typeof message.replyAnchor !== 'string' || !message.replyAnchor.length || message.replyAnchor.length > 256)) {
        delete message.replyAnchor
      }

      if ((message.type === 'permission_response' || message.type === 'computer_use_permission_response') &&
          (typeof message.inputAttemptId !== 'string' || !/^[\w-]{1,128}$/.test(message.inputAttemptId))) {
        delete message.inputAttemptId
      }
      if (message.type === 'permission_response' || message.type === 'ask_user_question_activity') {
        const { sessionId } = ws.data
        const toolName = pendingPermissionTool(sessionId, message)
        if (message.requestInstanceId !== undefined && !toolName) {
          // A stale notification must not cancel or reject the new prompt.
          if (ws.data.clientKind !== 'pet' && conversationService.hasPendingPermissionRequest(sessionId, message.requestId)) {
            syncPermissionRequests(ws)
          }
          return
        }
        if (toolName && message.requestInstanceId === undefined) {
          // Bind legacy decisions to the unique owner before any async work.
          message.requestInstanceId = pendingPermissionRequest(sessionId, message.requestId)?.requestInstanceId
        }
      }

      if (migrationMaintenance.isActive && message.type !== 'ping' && message.type !== 'sync_state') {
        if (message.type === 'user_message') releaseAcceptedPowerLease(ws, message.powerActivityLeaseId)
        if (
          (message.type === 'permission_response' || message.type === 'computer_use_permission_response') &&
          typeof message.requestId === 'string' && message.requestId.length > 0
        ) {
          // Rejecting a stale attempt must not unlock a decision on other devices.
          if (message.type === 'permission_response' && isPermissionSubmitting(ws.data.sessionId, message.requestId)) return
          sendApprovalError(ws, {
            type: 'error',
            message: 'Data migration is in progress',
            code: 'MIGRATION_IN_PROGRESS',
            requestId: message.requestId,
            inputAttemptId: message.inputAttemptId,
            ...(message.type === 'permission_response' && { requestInstanceId: message.requestInstanceId }),
            permissionType: message.type === 'permission_response' ? 'tool' : 'computer_use',
            approvalOutcome: 'rejected',
          })
        } else if (message.type === 'user_message') {
          const clientMessageId = cliInputId(ws, message)
          sendMessage(ws, {
            type: 'error', code: 'MIGRATION_IN_PROGRESS', message: 'Data migration is in progress', replyAnchor: message.replyAnchor,
            clearRequestId: message.clearRequestId,
            ...(clientMessageId && { clientMessageId, retryable: true }),
          })
          const { sessionId } = ws.data
          if ((clientMessageId || message.replyAnchor !== undefined) &&
              !hasLiveUserTurnForClient(sessionId) && !executingInputUuids.has(sessionId)) {
            sendMessage(ws, { type: 'status', state: 'idle' })
          }
        } else {
          sendError(ws, 'Data migration is in progress', 'MIGRATION_IN_PROGRESS',
            message.type === 'set_runtime_config' ? message.runtimeRequestId : undefined)
        }
        return
      }

      if (ws.data.clientKind === 'pet' && !isPetClientMessageAllowed(message)) {
        sendError(
          ws,
          `Message type ${(message as { type?: unknown }).type ?? 'unknown'} is not available to the pet window`,
          'PET_CAPABILITY_DENIED',
        )
        return
      }

      switch (message.type) {
        case 'get_native_delivery':
          void migrationMaintenance.track(reportNativeDelivery(ws, message.messageUuid))
          break

        case 'user_message': {
          const { sessionId, runtimeHost } = ws.data
          const id = message.nativeMessageUuid
          // Legacy clients can send a replacement and its body back-to-back.
          // The CLI admission gate below waits for that transition and reports
          // the original configuration error before it can release any input.
          const waitForSelection = message.runtimeRequestId === undefined && message.guideId === undefined &&
            !runtimeHost?.hasSession(sessionId) && (runtimeTransitionPromises.has(sessionId) || rejectedRuntimeConfigs.has(sessionId))
          if (!waitForSelection && !matchesRuntimeRequest(ws, message.runtimeRequestId)) {
            releaseAcceptedPowerLease(ws, message.powerActivityLeaseId)
            sendError(ws, RUNTIME_PROVIDER_UNAVAILABLE, 'RUNTIME_CONFIG_INVALID', message.runtimeRequestId)
            sendMessage(ws, {
              type: 'error', code: 'USER_TURN_FAILED', clientMessageId: cliInputId(ws, message),
              message: RUNTIME_PROVIDER_UNAVAILABLE, retryable: true,
            })
            if (!hasLiveUserTurnForClient(sessionId)) sendMessage(ws, { type: 'status', state: 'idle' })
            break
          }
          if (message.expertise !== undefined) {
            const expertise = parseExpertiseSelection(message.expertise)
            if (!expertise || (!ws.data.localTrustedRequest && !ws.data.localRuntimeControl) ||
                ws.data.h5Authorization || ws.data.remoteDeviceId || ws.data.clientKind === 'pet' || isMobileSidecar() ||
                id !== undefined || message.guideId !== undefined || message.replyAnchor !== undefined ||
                message.attachmentRequestId !== undefined || isSideChatId(sessionId) || runtimeHost?.hasSession(sessionId) ||
                conversationService.isTeamWorkerSession(sessionId)) {
              releaseAcceptedPowerLease(ws, message.powerActivityLeaseId)
              const clientMessageId = cliInputId(ws, message)
              const error = new ApiError(400, 'Invalid or unavailable expertise selection.', 'EXPERTISE_INVALID')
              sendMessage(ws, {
                type: 'error', message: error.message, code: userTurnErrorCode(error, clientMessageId),
                ...(clientMessageId && { clientMessageId, retryable: true }),
              })
              if (!hasLiveUserTurnForClient(sessionId) && !executingInputUuids.has(sessionId)) {
                sendMessage(ws, { type: 'status', state: 'idle' })
              }
              break
            }
            message.expertise = expertise
          }
          if (id !== undefined && (!validNativeUuid(id) || !ws.data.nativeAgentNode ||
              typeof message.content !== 'string' || message.content.trimStart().startsWith('/') || message.guideId !== undefined ||
              message.sessionReferences?.length || message.attachments?.length || message.ultracode)) {
            releaseAcceptedPowerLease(ws, message.powerActivityLeaseId)
            sendError(ws, 'Invalid native text message.', 'USER_TURN_FAILED')
            if (validNativeUuid(id) && ws.data.nativeAgentNode) void migrationMaintenance.track(reportNativeDelivery(ws, id, true))
            sendMessage(ws, { type: 'status', state: 'idle' })
            break
          }
          if (!ws.data.nativeAgentNode && runtimeHost?.driverOf(sessionId) === 'dsh-native') {
            releaseAcceptedPowerLease(ws, message.powerActivityLeaseId)
            sendMessage(ws, { type: 'error', message: 'This session requires the local desktop.', code: 'SESSION_ENGINE_UNAVAILABLE', clearRequestId: message.clearRequestId })
            sendMessage(ws, { type: 'status', state: 'idle' })
            break
          }
          const running = activeUserTurns.get(sessionId)
          if (id && running) {
            releaseAcceptedPowerLease(ws, message.powerActivityLeaseId)
            void migrationMaintenance.track(reportNativeDelivery(ws, id, true))
            break
          }
          const engine = engineOutputs.get(sessionId)
          if (message.guideId !== undefined || (runtimeHost?.hasSession(sessionId) &&
              (running || engine?.blocked || runtimeHost.pendingApprovals(sessionId).length) && message.content.trim() !== '/clear')) {
            releaseAcceptedPowerLease(ws, message.powerActivityLeaseId)
            void migrationMaintenance.track(handleRuntimeGuide(ws, message, running))
            break
          }
          const activeTurn: ActiveUserTurnState = { messageSent: false, expectedReplayUuid: id }
          if (waitForSelection || confirmedRuntimeRequests.has(ws)) {
            activeTurn.runtimeRegistration = ws.data.clientRegistration
          }
          const powerLeaseId = message.powerActivityLeaseId
          migrationMaintenance.track(handleUserMessage(ws, message, activeTurn)).catch((err) => {
            const sessionId = ws.data.sessionId
            void diagnosticsService.recordEvent({
              type: 'ws_user_message_failed',
              severity: 'error',
              sessionId,
              summary: err instanceof Error ? err.message : String(err),
              details: err,
            })
            console.error(`[WS] Unhandled error in handleUserMessage:`, err)
            // A queued/newer turn may have replaced this handler while an
            // earlier await was pending. Only the handler that still owns the
            // active-turn token may terminate the desktop state.
            if (
              activeUserTurns.get(sessionId) === activeTurn &&
              !activeTurn.cancelled
            ) {
              failSessionChatActivity(sessionId)
              releaseUserTurnWithoutResult(sessionId, activeTurn)
              emitSessionTurnEvent({ type: 'output', sessionId, message: { type: 'result', is_error: true, result: 'The request could not be started.' } })
              const titleState = sessionTitleState.get(sessionId)
              if (titleState) titleState.activeTurn = undefined
              const beforeDispatch = !activeTurn.sendStarted && !activeTurn.messageSent && !activeTurn.runtimeHost
              const clientMessageId = beforeDispatch ? unsentCliInputId(ws, activeTurn) : undefined
              sendMessage(ws, {
                type: 'error',
                message: !beforeDispatch ? 'Delivery was not confirmed. Check the session before resending.'
                  : err instanceof ApiError ? err.message : 'The request could not be started. Please retry.',
                code: activeTurn.cliInput && !beforeDispatch ? 'USER_TURN_FAILED' : userTurnErrorCode(err, clientMessageId),
                replyAnchor: message.replyAnchor,
                retryable: beforeDispatch,
                clientMessageId,
              })
              sendMessage(ws, { type: 'status', state: 'idle' })
            }
          }).finally(() => {
            releaseAcceptedPowerLease(ws, powerLeaseId)
            if (id && !activeTurn.messageSent && !activeTurn.nativeDispatch) {
              void migrationMaintenance.track(reportNativeDelivery(ws, id, true))
            }
          })
          break
        }

        case 'permission_response':
          void migrationMaintenance.track(handlePermissionResponse(ws, message))
          break

        case 'ask_user_question_activity':
          if (message.requestInstanceId === undefined) {
            conversationService.cancelAutoQuestionAnswer(ws.data.sessionId, message.requestId)
          } else {
            conversationService.cancelAutoQuestionAnswer(ws.data.sessionId, message.requestId, message.requestInstanceId)
          }
          break

        case 'computer_use_permission_response':
          handleComputerUsePermissionResponse(ws, message)
          break

        case 'set_permission_mode':
          void migrationMaintenance.track(handleSetPermissionMode(ws, message)).catch(() => {
            sendError(ws, 'Unable to apply the session permission mode.', 'PERMISSION_MODE_INVALID')
          })
          break

        case 'set_runtime_config':
          void migrationMaintenance.track(handleSetRuntimeConfig(ws, message))
          break

        case 'set_cli_runtime':
          void migrationMaintenance.track(handleSetCliRuntime(ws, message))
          break

        case 'set_antigravity_config':
          void migrationMaintenance.track(handleAntigravityConfig(ws, message))
          break

        case 'open_antigravity':
          void migrationMaintenance.track(openAntigravitySession(ws, message))
          break

        case 'open_native_agent':
          void migrationMaintenance.track(openNativeAgent(ws, message))
          break

        case 'prewarm_session':
          void migrationMaintenance.track(handlePrewarmSession(ws))
          break

        case 'sync_state':
          syncPermissionRequests(ws)
          void syncCliRuntime(ws)
          sendMessage(ws, {
            type: 'session_state',
            ...(ws.data.clientKind !== 'pet' && { stopTurnId: currentStopTurnId(ws.data.sessionId) ?? undefined }),
            turnState: hasLiveUserTurnForClient(ws.data.sessionId)
              ? 'running'
              : 'idle',
            activeBackgroundTaskIds: [
              ...(activeBackgroundTaskIds.get(ws.data.sessionId) ?? []),
            ],
          })
          break

        case 'stop_generation':
          if (!ws.data.nativeAgentNode && ws.data.runtimeHost?.driverOf(ws.data.sessionId) === 'dsh-native') {
            sendError(ws, 'This session requires the local desktop.', 'SESSION_ENGINE_UNAVAILABLE')
            break
          }
          if (message.target !== undefined) {
            void migrationMaintenance.track(handleTargetedStop(ws, message.target))
          } else if (hasApprovedTeamAddition(ws.data.sessionId)) {
            rejectChangedStop(ws)
          } else {
            handleStopGeneration(ws, { reapBackgroundTasks: true })
          }
          break

        case 'stop_background_task':
          void migrationMaintenance.track(handleStopBackgroundTask(ws, message))
          break

        case 'ping':
          sendMessage(ws, { type: 'pong' })
          break

        default:
          sendError(ws, `Unknown message type: ${(message as any).type}`, 'UNKNOWN_TYPE')
      }
    } catch (error) {
      sendError(ws, `Invalid message format: ${error}`, 'PARSE_ERROR')
    }
  },

  close(ws: SessionConnection, code: number, reason: string) {
    const { sessionId, channel } = ws.data

    if (channel === 'sdk') {
      console.log(`[WS] SDK disconnected from session: ${sessionId} (${code}: ${reason})`)
      conversationService.detachSdkConnection(sessionId, ws)
      return
    }

    if (activePetClient === ws) activePetClient = null

    console.log(`[WS] Client disconnected from session: ${sessionId} (${code}: ${reason})`)
    if (!removeActiveClient(sessionId, ws)) {
      console.log(`[WS] Ignoring stale client disconnect for session: ${sessionId}`)
      return
    }
    removeClientOutputCallback(ws)

    if (hasActiveClients(sessionId)) {
      return
    }

    // No clients left. A foreground turn or background task that is still
    // running must finish (issue #764) — never kill it just because a renderer
    // closed. Defer cleanup until all active work completes, then apply the
    // idle grace period. Sessions that are already idle go straight to the timer.
    if (hasActiveSessionWork(sessionId)) {
      // If the CLI runtime is already gone but turn/task bookkeeping lingers,
      // no completion event will ever arrive to clear it. Publish terminal
      // bookends now so a later reconnect does not re-hydrate a ghost "Running".
      // A deliberate restart never reaches here: it stops the runtime without
      // emitting an error result, and startSession re-creates the session.
      if (!conversationService.hasSession(sessionId) && hasTrackedTaskRecords(sessionId)) {
        const knownExit = runtimeExitStoppedSessions.has(sessionId)
        runtimeExitStoppedSessions.add(sessionId)
        if (!knownExit) runtimeExitFailedSessions.add(sessionId)
        activeCliRuns.delete(sessionId)
        cliRunsAwaitingBackgroundTasks.delete(sessionId)
        const turn = activeUserTurns.get(sessionId)
        if (turn && !sessionStartupPromises.has(sessionId)) clearActiveUserTurn(sessionId, turn)
        void emitStoppedForNonAgentTasksAfterRuntimeExit(sessionId)
        void emitAuthoritativeStoppedForActiveAgents(sessionId)
        scheduleDisconnectCleanup(sessionId)
        return
      }
      // A turn blocked on permission cannot finish without user input. Keep the
      // completion watcher for early cleanup, but also enforce the existing
      // pending-permission maximum so an abandoned prompt cannot pin the CLI.
      if (conversationService.getPendingPermissionRequests(sessionId).length > 0 || ws.data.runtimeHost?.pendingApprovals(sessionId).length) {
        scheduleDisconnectCleanup(sessionId, ws.data.runtimeHost)
      }
      console.log(`[WS] Session ${sessionId} still running after disconnect; keeping CLI alive until active work finishes`)
      watchTurnCompletionForCleanup(sessionId)
      return
    }

    scheduleDisconnectCleanup(sessionId, ws.data.runtimeHost)
    watchTurnCompletionForCleanup(sessionId)
  },

  drain(ws: SessionConnection) {
    // Backpressure handling - called when the socket is ready to receive more data
  },
}

function releaseAcceptedPowerLease(ws: SessionConnection, leaseId: unknown): void {
  if (ws.data.powerActivityLeaseAuthorized === true) releasePowerActivityLease(leaseId)
}

type RuntimeInputMessage = Extract<ClientMessage, { type: 'user_message' }>

function handleRuntimeGuide(ws: SessionConnection, message: RuntimeInputMessage, turn?: ActiveUserTurnState) {
  const { sessionId, runtimeHost: host, localRuntimeControl } = ws.data
  const guideId = typeof message.guideId === 'string' && /^[\w-]{1,128}$/.test(message.guideId) ? message.guideId : undefined
  function reject(code = 'RUNTIME_BUSY') {
    sendMessage(ws, { type: 'error', code, guideId, message: 'The active turn cannot take this guide.', replyAnchor: message.replyAnchor })
  }
  if (!host || !turn?.steer || turn.runtimeHost !== host || turn.cancelled || !turn.messageSent ||
      (!localRuntimeControl && turn.localController) || host.pendingApprovals(sessionId).length) {
    reject()
    return Promise.resolve()
  }
  const submit = async () => {
    if ((message.guideId !== undefined && !guideId) || typeof message.content !== 'string' ||
        message.ultracode || message.replyAnchor || getDesktopSlashCommand(message.content) ||
        (!localRuntimeControl && (message.sessionReferences?.length || message.attachments?.some(item => item.path)))) {
      return reject('RUNTIME_GUIDE_UNSUPPORTED')
    }
    if (turn.cancelled || activeUserTurns.get(sessionId) !== turn) return reject()
    const historyText = await resolveSessionReferenceContext(message.content, message.sessionReferences,
      id => sessionService.getSessionSummary(id).then(Boolean))
    if (!turn.steer || turn.cancelled || activeUserTurns.get(sessionId) !== turn) return reject()
    await turn.steer(message, historyText)
  }
  // Keep attachment preparation in submission order, even across two clients.
  turn.guideQueue = (turn.guideQueue ?? Promise.resolve()).then(submit).catch(() => reject())
  return turn.guideQueue
}

async function prepareRuntimeInput(
  sessionId: string, owner: RuntimeSession, message: RuntimeInputMessage, historyText: string,
  tools?: AntigravityLocalTools, signal?: AbortSignal,
) {
  const context = await (tools && signal && tools.prepareInput(sessionId, owner, message.content, message.sessionReferences, signal)
    || runtimeReferenceContext(message.content, message.sessionReferences,
      id => sessionService.getSessionHistoryPage(id, { limit: 24, mediaRefs: true, projectContext: false, signal }), { signal }))
  const prepared = message.attachments?.length
    ? await conversationService.prepareRuntimeAttachments(sessionId, message.attachments, owner.capabilities.prompt.image.state === 'native')
    : undefined
  const references = [...(prepared?.files ?? []), ...context.references]
  return {
    content: prepared?.history(historyText),
    prompt: {
      text: context.text,
      ...(prepared?.media.length && { attachments: prepared.media }),
      ...(references.length && { references }),
    },
  }
}

type EngineOutput = {
  host: RuntimeHost
  owner: RuntimeSession
  finished: Promise<void>
  blocked: boolean
  stopTurnId?: string
}
const engineOutputs = new Map<string, EngineOutput>()

async function publishRuntimeTitle(host: RuntimeHost, sessionId: string, owner: RuntimeSession, title?: string) {
  if (!title || isSideChatId(sessionId) || !isCurrentRuntime(host, sessionId, owner)) return
  if (await saveAiTitle(sessionId, title).catch(() => false) && isCurrentRuntime(host, sessionId, owner)) {
    sendToSession(sessionId, { type: 'session_title_updated', sessionId, title })
  }
}

export async function consumeEngineTurn(
  host: RuntimeHost, sessionId: string, owner: RuntimeSession, events: AsyncIterable<RuntimeEvent>,
) {
  if (!owner.accountFingerprint) {
    for await (const _event of events) { /* The host publishes events for unbound drivers. */ }
    return
  }
  let visible = false
  const completion = Promise.withResolvers<void>()
  const entry: EngineOutput = { host, owner, finished: completion.promise, blocked: false }
  const openTools = new Set<string>()
  const current = () => engineOutputs.get(sessionId) === entry && isCurrentRuntime(host, sessionId, owner)
  const output = runtimeTurnOutput(sessionService, sessionId, owner, message => {
    if (!current()) return
    if (!visible) {
      visible = true
      beginSessionChatActivity(sessionId)
      sendToSession(sessionId, { type: 'status', state: 'thinking' })
    }
    sendToSession(sessionId, message)
  }, current)
  engineOutputs.set(sessionId, entry)
  try {
    for await (const event of events) {
      if (!current()) break
      entry.stopTurnId ??= event.eventId
      if (event.kind === 'tool.started') openTools.add(event.toolCallId)
      if (event.kind === 'tool.completed') openTools.delete(event.toolCallId)
      entry.blocked = openTools.size > 0 || host.pendingApprovals(sessionId).length > 0
      output.consume(event)
    }
    if (!current()) return
    const { title, completed, reply, timing } = await output.finish(false)
    if (!current()) return
    await publishRuntimeTitle(host, sessionId, owner, title)
    if ((!visible && completed) || !current()) return
    const result = { type: 'result', is_error: !completed, result: reply }
    settleSessionChatActivity(sessionId, result)
    emitSessionTurnEvent({ type: 'output', sessionId, message: result })
    sendToSession(sessionId, completed
      ? { type: 'message_complete', usage: translateCliUsage(undefined), usageScope: 'unavailable', ...(timing ? { timing } : {}) }
      : output.error)
  } catch {
    if (visible && current()) sendToSession(sessionId, runtimeIncomplete)
  } finally {
    if (engineOutputs.get(sessionId) === entry) {
      engineOutputs.delete(sessionId)
      if (!activeUserTurns.has(sessionId)) flushAntigravityConfig(host, sessionId)
      if (visible && isCurrentRuntime(host, sessionId, owner) && !activeUserTurns.get(sessionId)?.messageSent) {
        sendToSession(sessionId, { type: 'status', state: 'idle' })
      }
      scheduleDisconnectedSessionCleanupIfIdle(sessionId, host)
    }
    completion.resolve()
  }
}

async function runBoundRuntimeTurn(
  host: RuntimeHost,
  sessionId: string,
  turn: ActiveUserTurnState,
  message: Extract<ClientMessage, { type: 'user_message' }>,
  historyText: string,
  workDir: string,
  ws: SessionConnection,
  admissionCurrent: () => boolean,
) {
  const { browserSessions: browsers, localTools } = ws.data
  const owner = host.getSession(sessionId)
  turn.runtimeHost = host
  cancelRuntimeSuggestion(host, sessionId)
  const uuid = turn.expectedReplayUuid!
  const ownsTurn = () => activeUserTurns.get(sessionId) === turn
  const current = () => ownsTurn() && !turn.cancelled
  const canSubmit = () => current() && isCurrentRuntime(host, sessionId, owner) &&
    (turn.messageSent || admissionCurrent())
  const background = engineOutputs.get(sessionId)
  if (background?.owner === owner) {
    if (host.pendingApprovals(sessionId).length) throw ApiError.conflict('Resolve the active request first')
    await background.finished
    if (!canSubmit()) return
  }
  const native = host.driverOf(sessionId) === 'dsh-native'
  const controller = !native && localTools ? new AbortController() : undefined
  turn.localController = controller
  const { prompt, content } = native
    ? { prompt: { text: message.content }, content: undefined }
    : await prepareRuntimeInput(sessionId, owner, message, historyText, localTools, controller?.signal)
  if (!current()) return
  if (!isCurrentRuntime(host, sessionId, owner)) throw ApiError.conflict('Runtime changed during input preparation')
  const history = !native && !isSideChatId(sessionId) && sessionService.shouldPersistSession()
    ? await startRuntimeFileHistory(sessionId, workDir, uuid) : undefined
  const binding = (await sessionService.getSessionLaunchInfo(sessionId))?.executionBinding
  const isAgyCompact = binding?.engineId === 'antigravity' && /^\/compact(?:\s+|$)/i.test(message.content.trim())
  let keepFiles = false
  // A crashed process may leave confirmed tool starts without terminal frames.
  let exitedInstallation: string | undefined
  const unsubscribe = host.onConnectionExit(({ installationId }) => {
    if (!host.hasSession(sessionId)) exitedInstallation ??= installationId
  })
  // A live owner still records interrupted tools on Stop. Crash recovery
  // loses its write authority on Stop, including queued tool checkpoints.
  const canWrite = () => ownsTurn() && (isCurrentRuntime(host, sessionId, owner) ||
    Boolean(!turn.cancelled && exitedInstallation && !host.hasSession(sessionId)))
  const output = runtimeTurnOutput(sessionService, sessionId, owner,
    frame => sendToSession(sessionId, frame), canWrite, uuid, native)
  let completed = false
  let reply = ''
  let outcome: 'completed' | 'cancelled' | 'error' | 'not_sent' | undefined
  let inputRecorded = false
  let bridgeChanged = false
  let settled = false
  try {
    if (!canSubmit()) return
    let inherited: string | undefined
    if (native) {
      bridgeChanged = owner.isNativeBridgeCurrent?.() === false
      if (bridgeChanged) return
      turn.nativeDispatch = 'writing'
      await sessionService.appendRuntimeMessage(sessionId, owner, {
        delivery: { messageUuid: uuid, state: 'prepared', requiresDispatch: true },
      }, canSubmit)
      if (!canSubmit()) return
      const phase = () => {
        if (!ownsTurn() || sessionClearInProgress.has(sessionId) || !isCurrentRuntime(host, sessionId, owner)) return
        if (turn.nativeDispatch === 'started' || (turn.cancelled && turn.nativeDispatch !== 'stopped')) return
        return turn.nativeDispatch
      }
      const markUnsent = await sessionService.appendNativeInput(sessionId, owner, { text: historyText, uuid }, phase)
      inputRecorded = true
      // Keep ownership through the unsent receipt, then retire the stale route.
      bridgeChanged = owner.isNativeBridgeCurrent?.() === false
      if (!bridgeChanged && canSubmit()) {
        // A durable intent makes every subsequent interruption ambiguous,
        // including an exception thrown synchronously by host.send.
        await sessionService.appendRuntimeMessage(sessionId, owner, { dispatch: uuid }, () => phase() !== undefined)
        bridgeChanged = owner.isNativeBridgeCurrent?.() === false
      }
      const revoked = !admissionCurrent()
      if ((bridgeChanged || revoked) && current() && isCurrentRuntime(host, sessionId, owner)) turn.nativeDispatch = 'stopped'
      if (turn.cancelled || bridgeChanged || revoked) {
        await markUnsent()
        outcome = 'not_sent'
        settled = true
        return
      }
    } else if (!isAgyCompact) {
      inherited = await sessionService.appendRuntimeMessage(sessionId, owner, {
        text: historyText, uuid, content,
      }, canSubmit)
    }
    if (!canSubmit()) return
    const browserTurn = native ? undefined : browsers?.begin(sessionId, owner, uuid)
    const localTurn = controller && localTools?.begin(sessionId, owner, uuid, controller.signal, message.sessionReferences)
    try {
      // Revoke proof before entering the host, including a synchronous throw.
      if (native) turn.nativeDispatch = 'started'
      const events = host.send(sessionId, {
        ...prompt,
        ...(native && { messageUuid: uuid }),
        text: inherited ? withRuntimeHistory(prompt.text, inherited, isSideChatId(sessionId)) : prompt.text,
        ...(history && { beforeTool: history.beforeTool }),
        ...(localTurn && { resolveLocalTool: localTurn.resolveTool }),
      })
      localTurn?.activate()
      const guides = new Map<string, { message: RuntimeInputMessage; content: string | Record<string, unknown>[] }>()
      if (!native) turn.steer = async (guide, text) => {
        if (!canSubmit() || !turn.steer || host.pendingApprovals(sessionId).length) throw ApiError.conflict('Runtime is busy')
        const input = await prepareRuntimeInput(sessionId, owner, guide, text, localTools, controller?.signal)
        if (!canSubmit() || !turn.steer) throw ApiError.conflict('Runtime changed')
        const id = crypto.randomUUID()
        host.steer(sessionId, input.prompt, id)
        guides.set(id, { message: guide, content: input.content ?? text })
      }
      turn.messageSent = true
      emitSessionTurnEvent({ type: 'input-committed', sessionId })
      if (!isAgyCompact) {
        commitImReply(ws, uuid, message.replyAnchor)
        sendToSession(sessionId, {
          type: 'user_message_replay', content: message.content, messageUuid: uuid,
          ...(message.attachments?.length && typeof message.attachmentRequestId === 'string' &&
            /^[\w-]{1,128}$/.test(message.attachmentRequestId) && { attachmentRequestId: message.attachmentRequestId }),
          ...(message.sessionReferences?.length && { sessionReferences: message.sessionReferences }),
        })
      }
      for await (const event of events) {
        if (!ownsTurn()) break
        if (native && (event.kind === 'diagnostic' || event.kind === 'turn.completed')) {
          const proof = event.native as { messageUuid?: string; consumed?: boolean; flushed?: boolean } | undefined
          if (proof?.messageUuid === uuid) {
            if (event.kind === 'diagnostic' && (event.code === 'dsh.input.accepted' || event.code === 'dsh.input.consumed')) {
              const state = event.code === 'dsh.input.accepted' ? 'accepted' : 'consumed'
              await sessionService.appendRuntimeMessage(sessionId, owner, { delivery: { messageUuid: uuid, state } }, canWrite)
              sendMessage(ws, { type: 'native_delivery', messageUuid: uuid, state })
            } else if (event.kind === 'turn.completed' && proof.consumed && proof.flushed) {
              outcome = event.reason === 'end_turn' ? 'completed' : event.reason === 'cancelled' ? 'cancelled' : 'error'
            }
          }
        }
        if (event.kind === 'input.steered') {
          const guide = guides.get(event.messageUuid)
          if (!guide) continue
          guides.delete(event.messageUuid)
          localTurn?.replaceReferences(guide.message.sessionReferences)
          output.guide(event.messageUuid, guide.content)
          emitSessionTurnEvent({ type: 'input-committed', sessionId })
          const { content, guideId, sessionReferences } = guide.message
          sendToSession(sessionId, { type: 'user_message_replay', messageUuid: event.messageUuid, content, guideId, sessionReferences })
          continue
        }
        if (turn.cancelled && !(event.kind === 'tool.completed' && event.incomplete)) continue
        output.consume(event)
      }
    } finally {
      turn.steer = undefined
      browserTurn?.dispose()
      controller?.abort()
      await localTurn?.dispose()
    }
    if (!canWrite() || (turn.cancelled && !sessionStopRequested.has(sessionId))) return
    if (!host.hasSession(sessionId)) {
      if (!current() || !exitedInstallation || !output.hadTools) return
      const binding = (await sessionService.getSessionLaunchInfo(sessionId))?.executionBinding
      if (!current() || host.hasSession(sessionId) || binding?.installationId !== exitedInstallation ||
          binding.nativeSessionId !== owner.nativeSessionId || binding.accountFingerprint !== owner.accountFingerprint) return
    }
    const snapshot = output.hasFileOperations ? await history?.finish() : undefined
    const saved = await output.finish(Boolean(turn.cancelled), isAgyCompact ? undefined : snapshot)
    if (native) {
      if (!saved.saved || !outcome || (outcome === 'completed' && !saved.completed)) return
      await sessionService.appendRuntimeMessage(sessionId, owner, { delivery: { messageUuid: uuid, state: outcome } }, canWrite)
      settled = true
    }
    keepFiles = Boolean(saved.saved && snapshot)
    if (current()) await publishRuntimeTitle(host, sessionId, owner, saved.title)
    completed = saved.completed
    reply = saved.reply
  } catch {
    // The prompt may already have been consumed. Never reroute or suggest automatic retry.
    completed = false
  } finally {
    await output.drain()
    unsubscribe()
    if (!keepFiles) await history?.dispose().catch(() => {})
    if (current()) {
      const result = { type: 'result', is_error: !completed, result: reply }
      settleSessionChatActivity(sessionId, result)
      emitSessionTurnEvent({ type: 'output', sessionId, message: result })
      if (completed) sendToSession(sessionId, {
        type: 'message_complete', usage: translateCliUsage(undefined), usageScope: 'unavailable',
        ...(output.timing ? { timing: output.timing } : {}),
      })
      else sendToSession(sessionId, output.error)
    }
    if ((turn.nativeDispatch === 'writing' || turn.nativeDispatch === 'stopped') && !inputRecorded && ownsTurn() &&
        !sessionClearInProgress.has(sessionId) && isCurrentRuntime(host, sessionId, owner)) {
      // A failed input append can leave just the reservation, or an uncertain user row.
      const receipt = await sessionService.getNativeDelivery(sessionId, uuid).catch(() => undefined)
      if (receipt?.state === 'not_sent') {
        outcome = 'not_sent'
        settled = true
      } else if (receipt?.state === 'unknown') {
        inputRecorded = true
      }
    }
    if (turn.nativeDispatch && ownsTurn() && !sessionClearInProgress.has(sessionId)) {
      sendToSession(sessionId, { type: 'native_delivery', messageUuid: uuid, state: settled && outcome ? outcome : 'unknown' })
    }
    if ((bridgeChanged || (inputRecorded && !settled)) && ownsTurn() &&
        !sessionClearInProgress.has(sessionId) && isCurrentRuntime(host, sessionId, owner)) {
      await host.closeSession(sessionId, true).catch(() => {})
      void notifyNativeAgentExit(sessionId)
    }
    const notifyIdle = ownsTurn() && (!turn.cancelled || sessionStopRequested.has(sessionId))
    releaseUserTurnWithoutResult(sessionId, turn)
    if (notifyIdle) sendToSession(sessionId, { type: 'status', state: 'idle' })
    if (!native && notifyIdle && completed && !turn.cancelled && !isSideChatId(sessionId)) {
      void suggestAfterRuntimeTurn(host, sessionId, owner).catch(() => {})
    }
  }
}

function cliInputId(ws: SessionConnection, message: RuntimeInputMessage) {
  const { clientMessageId, content } = message
  if (typeof clientMessageId !== 'string' || !/^[\w-]{1,128}$/.test(clientMessageId)) return
  if (message.replyAnchor !== undefined || message.guideId !== undefined || message.nativeMessageUuid !== undefined ||
      message.attachmentRequestId !== undefined || typeof content !== 'string' || content.trimStart().startsWith('/')) return
  const { sessionId, clientKind, runtimeHost } = ws.data
  if (clientKind === 'pet' || runtimeHost?.hasSession(sessionId) || !activeSessions.get(sessionId)?.has(ws)) return
  return clientMessageId
}

function unsentCliInputId(ws: SessionConnection, turn: ActiveUserTurnState) {
  const input = turn.cliInput
  if (input?.sender !== ws || turn.cliInputReplayed || turn.messageSent || turn.cancelled || turn.runtimeHost ||
      !activeSessions.get(ws.data.sessionId)?.has(ws)) return
  return input.clientMessageId
}

// Desktop validates correlated admission failures before restoring a draft.
// Preserve other API codes for callers that do not use this protocol.
const CLI_ADMISSION_ERRORS = new Set([
  'MIGRATION_IN_PROGRESS', 'SESSION_ADMISSION_CHANGED', 'SESSION_WORKER_CAPACITY', 'CONFLICT', 'USER_TURN_FAILED',
])

function userTurnErrorCode(error: unknown, clientMessageId?: string): string {
  if (!(error instanceof ApiError) || !error.code) return 'USER_TURN_FAILED'
  return clientMessageId && !CLI_ADMISSION_ERRORS.has(error.code) ? 'USER_TURN_FAILED' : error.code
}

function refuseSupersededCliInput(turn: ActiveUserTurnState) {
  const input = turn.cliInput
  if (!input?.superseded) return
  const clientMessageId = unsentCliInputId(input.sender, turn)
  turn.cliInput = undefined
  if (clientMessageId) {
    sendMessage(input.sender, {
      type: 'error', code: 'RUNTIME_BUSY', clientMessageId,
      message: 'Another input replaced this message before it was sent.',
    })
  }
}

async function handleUserMessage(
  ws: SessionConnection,
  message: Extract<ClientMessage, { type: 'user_message' }>,
  activeTurn: ActiveUserTurnState,
  delivery?: TurnDelivery,
) {
  const persistTitleSource = sessionService.shouldPersistSession()
  const { sessionId } = ws.data
  const collaboration = delivery && !delivery.scheduledTask

  if (sessionRewinds.has(sessionId)) {
    sendMessage(ws, {
      type: 'error', replyAnchor: message.replyAnchor, code: 'USER_TURN_FAILED', retryable: true,
      clearRequestId: message.clearRequestId,
      clientMessageId: delivery ? undefined : cliInputId(ws, message),
      message: 'The conversation is being rewound. Please retry when it finishes.',
    })
    sendMessage(ws, { type: 'status', state: 'idle' })
    return
  }

  const desktopSlashCommand = delivery ? null : getDesktopSlashCommand(message.content)
  if (desktopSlashCommand?.commandName === 'clear' && desktopSlashCommand.args.trim()) {
    sendMessage(ws, {
      type: 'error', replyAnchor: message.replyAnchor,
      message: 'The /clear command does not accept arguments.',
      code: 'INVALID_SLASH_COMMAND_ARGS',
    })
    sendMessage(ws, { type: 'status', state: 'idle' })
    return
  }

  if (desktopSlashCommand?.commandName === 'clear') {
    if (isSideChatId(sessionId)) {
      sendMessage(ws, { type: 'error', message: 'Close the temporary chat instead of clearing it', code: 'SIDE_CHAT_CLEAR_UNAVAILABLE', clearRequestId: message.clearRequestId })
      sendMessage(ws, { type: 'status', state: 'idle' })
      return
    }
    await handleDesktopClearCommand(ws, message.replyAnchor, message.clearRequestId)
    return
  }

  // Approval validation still needs the planning turn's identity. An explicit
  // follow-up replaces the automatic continuation, not that turn's ownership.
  if (!delivery) {
    for (const approval of approvalTransitions.get(sessionId)?.values() ?? []) {
      if (!('controller' in approval) || approval.started || approval.controller.signal.aborted ||
          !isPendingApproval(sessionId, approval)) continue
      approval.waitingInput = true
      const transition = await waitForRuntimeTransitionBeforeUserTurn(ws, message)
      if (!transition.ok || approval.controller.signal.aborted || migrationMaintenance.isActive) return
      break
    }
  }

  const previous = activeUserTurns.get(sessionId)
  const clientMessageId = delivery ? undefined : cliInputId(ws, message)
  // An inbox reservation already owns its occurrence or assignment. A manual
  // follow-up can take over once the host has committed the delivery.
  if (!delivery && previous?.inboxDelivery && !previous.messageSent && !previous.cancelled) {
    sendMessage(ws, {
      type: 'error', code: 'RUNTIME_BUSY', retryable: true, clientMessageId, replyAnchor: message.replyAnchor,
      message: 'A background message is starting. Retry once it has started.',
    })
    return
  }

  // Keep a stopped-turn fence until the replacement replay proves that later
  // output belongs to this turn, while allowing validated input to start its
  // own activity lifecycle.
  sessionService.claimPlaceholder(sessionId)
  beginSessionChatActivity(sessionId, delivery?.scheduledResult)
  clearPrewarmState(sessionId)

  activeTurn.expectedReplayUuid ??= crypto.randomUUID()
  activeTurn.expectedLocalCommand = desktopSlashCommand ?? undefined
  activeTurn.replacementAfterStop =
    sessionStopRequested.has(sessionId) || agentStopRequestedSessions.has(sessionId)
  activeTurn.admissionPending = !collaboration
  activeTurn.inboxDelivery = Boolean(delivery)
  if (clientMessageId) activeTurn.cliInput = { sender: ws, clientMessageId }
  activeUserTurns.set(sessionId, activeTurn)
  if (previous?.cliInput && !previous.messageSent && !previous.cancelled) {
    previous.cliInput.superseded = true
    // Once the write starts, wait for an explicit false from the original send.
    if (!previous.sendStarted) refuseSupersededCliInput(previous)
  }
  sendMessage(ws, {
    type: 'status', state: 'thinking', verb: 'Thinking',
    ...(activeTurn.cliInput && { clientMessageId: activeTurn.cliInput.clientMessageId }),
  })
  releaseAcceptedPowerLease(ws, message.powerActivityLeaseId)
  nonAgentStopRequestedSessions.delete(sessionId)
  clearBackgroundTaskDisconnectCeiling(sessionId)

  const content = await resolveSessionReferenceContext(message.content, message.sessionReferences,
    async id => Boolean(await sessionService.getSessionSummary(id)))
  if (activeUserTurns.get(sessionId) !== activeTurn || activeTurn.cancelled) return
  let admission: Awaited<ReturnType<typeof admitSessionUserTurn>> | undefined
  const admissionCurrent = () => admission?.isCurrent?.() ?? true
  function rejectChangedAdmission() {
    if (admissionCurrent() || activeTurn.messageSent || activeTurn.cliInputReplayed) return false
    if (activeUserTurns.get(sessionId) !== activeTurn || activeTurn.cancelled) return true
    releaseUserTurnWithoutResult(sessionId, activeTurn)
    sendMessage(ws, {
      type: 'error', replyAnchor: message.replyAnchor, retryable: true,
      clientMessageId: unsentCliInputId(ws, activeTurn),
      code: 'SESSION_ADMISSION_CHANGED', message: 'Session admission changed before delivery. Retry the turn.',
    })
    sendMessage(ws, { type: 'status', state: 'idle' })
    return true
  }
  if (!collaboration) {
    try {
      admission = await admitSessionUserTurn(
        sessionId,
        () => activeUserTurns.get(sessionId) === activeTurn && !activeTurn.cancelled,
        delivery?.scheduledTask ? delivery.signal : undefined,
      )
    } catch (error) {
      if (activeUserTurns.get(sessionId) === activeTurn && !activeTurn.cancelled) {
        releaseUserTurnWithoutResult(sessionId, activeTurn)
        const clientMessageId = unsentCliInputId(ws, activeTurn)
        sendMessage(ws, {
          type: 'error', replyAnchor: message.replyAnchor,
          clientMessageId,
          message: error instanceof Error ? error.message : 'The request could not be started. Please retry.',
          code: userTurnErrorCode(error, clientMessageId),
          retryable: true,
        })
        sendMessage(ws, { type: 'status', state: 'idle' })
      }
      return
    }
  }
  try {
    if (activeUserTurns.get(sessionId) !== activeTurn || activeTurn.cancelled) return
    if (rejectChangedAdmission()) return
    activeTurn.admissionPending = false
    if (!delivery) emitSessionTurnEvent({ type: 'user-input', sessionId })

    const initialRuntimeTransition = await waitForRuntimeTransitionBeforeUserTurn(ws, message, activeTurn)
    if (
      !initialRuntimeTransition.ok ||
      activeUserTurns.get(sessionId) !== activeTurn ||
      activeTurn.cancelled
    ) {
      releaseUserTurnWithoutResult(sessionId, activeTurn)
      return
    }
    if (initialRuntimeTransition.waited) {
      sendMessage(ws, { type: 'status', state: 'thinking', verb: 'Thinking' })
    }

    if (delivery) {
      await getCliDeliveryLaunch(sessionId)
      if (activeUserTurns.get(sessionId) !== activeTurn || activeTurn.cancelled) return
      if (rejectChangedAdmission()) return
      if (delivery.scheduledTask) emitSessionTurnEvent({ type: 'user-input', sessionId })
    }
    const host = ws.data.runtimeHost
    let sideStartup: SideChatStartup | undefined
    if (isSideChatId(sessionId)) {
      const side = getSideChat(sessionId)
      if (!side) throw ApiError.conflict('Side chat expired')
      await verifySideChatRoots(side)
      if (activeUserTurns.get(sessionId) !== activeTurn || activeTurn.cancelled) return
      if (side.runtime && !host?.hasSession(sessionId)) throw ApiError.conflict('Side chat engine unavailable')
      if (side.history && !side.started) sideStartup = captureSideChatStartup(side, side.launchInfo.workDir)
    }
    const running = conversationService.hasSession(sessionId)
    const launchInfo = running ? undefined : await sessionService.getSessionLaunchInfo(sessionId)
    const binding = launchInfo?.executionBinding
    if (message.expertise && !running) {
      const cli = resolveClaudeCodeRuntimeId(cliRuntimeOverrides.get(sessionId) ?? launchInfo?.cliRuntimeId)
      if (cli === 'installed' || (!cli && process.env.CLAUDE_CLI_PATH) || launchInfo?.agentProfile === 'lean' ||
          launchInfo?.isTeamWorker || (binding && binding.driverId !== 'legacy-echoflow-runtime')) {
        throw ApiError.conflict('Expertise requires the bundled standard CLI.')
      }
    }
    if (message.nativeMessageUuid || binding?.driverId === 'dsh-native' || host?.driverOf(sessionId) === 'dsh-native') {
      if (binding?.driverId !== 'dsh-native' || host?.driverOf(sessionId) !== 'dsh-native' || !ws.data.nativeAgentNode) {
        throw ApiError.conflict(`Resume ${NATIVE_AGENT_NAME} on the desktop before sending a message`)
      }
      if (delivery || desktopSlashCommand || message.ultracode || message.expertise || message.attachments?.length ||
          message.sessionReferences?.length || !message.content.trim()) {
        throw ApiError.conflict(`${NATIVE_AGENT_NAME} currently accepts plain text only`)
      }
      if (Buffer.byteLength(JSON.stringify({ type: 'user_message', content: message.content, nativeMessageUuid: message.nativeMessageUuid })) > nativeMessageBytes) {
        throw ApiError.badRequest(`${NATIVE_AGENT_NAME} messages must fit in 4 MiB`)
      }
      const owner = host.getSession(sessionId)
      if (message.nativeMessageUuid && await sessionService.getNativeDelivery(sessionId, message.nativeMessageUuid)) {
        if (activeUserTurns.get(sessionId) !== activeTurn) return
        mobileActivityClock.finish(sessionId)
        releaseUserTurnWithoutResult(sessionId, activeTurn)
        sendMessage(ws, { type: 'status', state: 'idle' })
        return
      }
      if (!binding.providerId || !binding.modelId ||
          binding.accountFingerprint !== await providerService.nativeModelFingerprint(binding.providerId, binding.modelId)) {
        throw ApiError.conflict('Restore the selected model provider before sending a message')
      }
      if (!isCurrentRuntime(host, sessionId, owner)) throw ApiError.conflict(`${NATIVE_AGENT_NAME} disconnected`)
    }
    if (host?.hasSession(sessionId)) {
      const isAgyCompact = binding?.engineId === 'antigravity' && desktopSlashCommand?.commandName === 'compact' &&
        /^\/compact(?:\s+|$)/i.test(message.content.trim())
      const commandAllowed = isAgyCompact || !desktopSlashCommand ||
        host.getSession(sessionId).snapshot?.commands?.some(command => command.name === desktopSlashCommand.commandName)
      if (delivery || !commandAllowed || message.ultracode || message.expertise) {
        throw ApiError.conflict('The bound runtime does not support this operation')
      }
      if (!ws.data.localRuntimeControl && (message.sessionReferences?.length || message.attachments?.some(item => item.path))) {
        throw ApiError.conflict('Local file and session references require the desktop host')
      }
      const workDir = await sessionService.getSessionWorkDir(sessionId)
      if (!workDir) throw ApiError.conflict('Runtime workspace is unavailable')
      await withRuntimeCheckout(workDir, async () => {
        if (activeUserTurns.get(sessionId) !== activeTurn || activeTurn.cancelled) return
        if (rejectChangedAdmission()) return
        await runBoundRuntimeTurn(host, sessionId, activeTurn, message, content, workDir, ws, admissionCurrent)
        rejectChangedAdmission()
      })
      return
    }

    // Track and emit the first placeholder title before CLI startup/streaming.
    let titleState = sessionTitleState.get(sessionId)
    if (!titleState) {
      const { hasCustomTitle, hasExistingTranscript } = await readTitleStateMetadata(sessionId)
      if (activeUserTurns.get(sessionId) !== activeTurn || activeTurn.cancelled) return
      titleState = {
        userMessageCount: 0,
        hasCustomTitle,
        hasExistingTranscript,
        persistTitleSource,
        firstUserMessage: '',
        completedTurns: [],
        startedGenerationKeys: new Set<string>(),
        pendingSaves: new Set(),
        generationSeq: 0,
      }
      sessionTitleState.set(sessionId, titleState)
    }
    const titleInput = delivery?.scheduledTask ? '' : getTitleInputForUserMessage(message.content, desktopSlashCommand)
    let titleTurnNumber: number | null = null
    if (titleInput) {
      titleState.persistTitleSource &&= persistTitleSource
      titleState.userMessageCount++
      titleTurnNumber = titleState.userMessageCount
      titleState.activeTurn = {
        count: titleTurnNumber,
        userText: titleInput,
        assistantText: '',
      }
      if (titleState.userMessageCount === 1) {
        titleState.firstUserMessage = titleInput
      }
      // Finish the local title write before startup scans and replaces the
      // empty transcript. Concurrent metadata I/O can invalidate those reads.
      await triggerTitleGeneration(ws, sessionId, 'user-message')
    }

    if (activeUserTurns.get(sessionId) !== activeTurn || activeTurn.cancelled) return

    if (rejectChangedAdmission()) {
      discardActiveTitleTurn(sessionId, titleTurnNumber)
      return
    }
    // 启动 CLI 子进程（如果还没有）
    try {
      await ensureCliSessionStarted(ws, sessionId, delivery ? 'inbox' : 'user_message', sideStartup)
    } catch (err) {
      if (activeUserTurns.get(sessionId) !== activeTurn || activeTurn.cancelled) return
      const errMsg = err instanceof Error ? err.message : String(err)
      const unavailable = err instanceof ApiError && err.code === 'RUNTIME_CONFIG_INVALID'
      if (unavailable) rejectRuntimeProvider(ws, message.runtimeRequestId)
      const code = unavailable ? 'USER_TURN_FAILED'
        : err instanceof ConversationStartupError ? err.code : 'CLI_START_FAILED'
      console.error(`[WS] CLI start failed for ${sessionId}: ${errMsg}`)
      const diagnosticMessage = unavailable ? errMsg : await buildSessionStartupDiagnosticMessage(sessionId, errMsg)
      if (activeUserTurns.get(sessionId) !== activeTurn || activeTurn.cancelled) return
      sendMessage(ws, {
        type: 'error', replyAnchor: message.replyAnchor,
        message: diagnosticMessage,
        code,
        clientMessageId: unsentCliInputId(ws, activeTurn),
        retryable: unavailable || (err instanceof ConversationStartupError && err.retryable),
      })
      sendMessage(ws, { type: 'status', state: 'idle' })
      failSessionChatActivity(sessionId)
      releaseUserTurnWithoutResult(sessionId, activeTurn)
      if (!collaboration) emitSessionTurnEvent({ type: 'output', sessionId, message: { type: 'result', is_error: true, result: diagnosticMessage } })
      return
    }

    if (activeUserTurns.get(sessionId) !== activeTurn || activeTurn.cancelled) {
      stopRuntimeStartedByCancelledAdmission(sessionId, activeTurn)
      return
    }

    const startupRuntimeTransition = await waitForRuntimeTransitionBeforeUserTurn(ws, message, activeTurn, { wasRunning: running })
    if (
      startupRuntimeTransition.ok &&
      activeUserTurns.get(sessionId) === activeTurn &&
      !activeTurn.cancelled
    ) {
      if (startupRuntimeTransition.waited) {
        sendMessage(ws, { type: 'status', state: 'thinking', verb: 'Thinking' })
      }
    } else {
      releaseUserTurnWithoutResult(sessionId, activeTurn)
      return
    }

    // A queued runtime change may have replaced the process since admission.
    if (message.expertise && !conversationService.supportsExpertise(sessionId)) {
      throw ApiError.conflict('Expertise requires the bundled standard CLI.')
    }
    const oneTurnUltracode = message.ultracode === true && !delivery && message.replyAnchor === undefined && !desktopSlashCommand
    const selectedCommand = !delivery && message.replyAnchor === undefined && ws.data.clientKind !== 'pet' &&
      !isSideChatId(sessionId) && matchPromptCommand(message.content, message.selectedCommand)
    if (oneTurnUltracode) {
      const runtime = conversationService.getSessionRuntimeSelection(sessionId)
      if (!ws.data.localRuntimeControl || runtime?.providerId !== null || !supportsClaudeXHigh(runtime.modelId) ||
          conversationService.getSessionCliRuntimeId(sessionId) === 'installed') {
        throw ApiError.badRequest('One-turn Ultracode requires the bundled desktop runtime and an xhigh-capable Claude model.')
      }
    }
    bindSessionTurnObserver(sessionId)

    // Register the callback before sending the turn so startup errors are not lost.
    // Keep output muted until the current user turn is enqueued to avoid forwarding
    // any pre-turn SDK chatter as fresh chat history.
    let userMessageSent = false
    const shouldForwardCurrentTurnLocalCommand =
      createCurrentTurnLocalCommandForwarder(desktopSlashCommand)
    const removeTitleOutputCallback = titleTurnNumber === null
      ? null
      : bindTitleSessionOutput(ws, sessionId, activeTurn, () => userMessageSent)
    const discardTitle = () => {
      removeTitleOutputCallback?.()
      discardActiveTitleTurn(sessionId, titleTurnNumber)
    }

    bindAllClientSessionOutputs(sessionId, {
      shouldForward: (cliMsg) => {
        if (
          userMessageSent ||
          belongsToEarlierInput(sessionId, activeTurn, cliMsg) ||
          // Background memory saves can arrive after result while the next input is being prepared.
          (cliMsg.type === 'system' && cliMsg.subtype === 'memory_saved') ||
          (cliMsg.type === 'result' && cliMsg.is_error) ||
          isAgentRunMessageFrame(cliMsg)
        ) {
          return true
        }
        return shouldForwardCurrentTurnLocalCommand(cliMsg)
      },
    })
    const removeActiveTurnOutputCallback = bindActiveUserTurnCompletion(ws, sessionId, activeTurn)

    // The renderer may have left while the CLI was still starting, before this
    // turn could flip messageSent=true. The disconnect handler cannot attach an
    // effective output watcher until the ConversationService session exists, so
    // refresh it here, immediately before sending the turn, to observe a
    // permission request that arrives after the disconnect.
    refreshDisconnectedTurnCleanupWatcher(sessionId)

    // Attachment preparation may yield. A deferred selection belongs to the
    // next turn, so compare the live CLI against this turn's captured owner.
    const inputRuntime = runtimeOverrides.get(sessionId)
    let ownerChanged = false
    const canSendInput = () => {
      if (activeUserTurns.get(sessionId) !== activeTurn || activeTurn.cancelled || !admissionCurrent()) return false
      if (inputRuntime?.preserveProvider && !matchesRuntime(inputRuntime, conversationService.getSessionRuntimeSelection(sessionId))) {
        ownerChanged = true
      }
      return !ownerChanged
    }
    const beforeSend = inputRuntime?.preserveProvider ? async () => {
      if (!canSendInput()) return false
      const runtime = await resolveCliRuntime(sessionId, inputRuntime, true).catch(() => 'invalid' as const)
      if (!runtime || typeof runtime === 'string') ownerChanged = true
      if (!canSendInput()) return false
      return delivery?.beforeSend?.() ?? true
    } : delivery?.beforeSend
    activeTurn.sendStarted = true
    const sent = delivery
      ? await (async () => {
          if (activeUserTurns.get(sessionId) !== activeTurn || activeTurn.cancelled) return false
          const request = delivery.scheduledTask
            ? { subtype: 'enqueue_scheduled_task', message_id: delivery.messageId, text: content, scheduled_task: delivery.scheduledTask, start_if_idle: true }
            : { subtype: 'enqueue_session_message', message_id: delivery.messageId, sender_session_id: delivery.sourceSessionId, text: content, start_if_idle: true }
          const canSend = () => canSendInput() && (delivery.canSend?.() ?? true)
          let result: Record<string, unknown>
          try {
            result = await conversationService.requestControl(
              sessionId, request, 10_000, delivery.signal, canSend, beforeSend,
              delivery.scheduledTask ? owner => bindScheduledDelivery(
                sessionId, activeTurn, owner, removeActiveTurnOutputCallback, delivery.onDispatch,
              ) : undefined,
            )
          } catch (error) {
            const dispatched = activeTurn.scheduledDelivery
            if (ownerChanged && !dispatched) return false
            const unknown = error instanceof ControlRequestOutcomeUnknownError
            if (unknown && dispatched?.consumed) {
              // A live receipt is stronger evidence than a lost queue acknowledgment.
              activeTurn.collaborationAck = 'queued'
              return true
            }
            // Scheduled writes always bind their process first. A peer write
            // can still produce a receipt after losing its acknowledgement.
            if (!dispatched && (delivery.scheduledTask || (!unknown && !activeTurn.messageSent))) {
              removeActiveTurnOutputCallback()
              discardTitle()
            }
            if (dispatched && !dispatched.started && !unknown) {
              activeTurn.messageSent = false
              dispatched.finish()
            }
            throw error
          }
          if (result.status !== 'queued' && result.status !== 'consumed') return false
          activeTurn.collaborationAck = result.status
          activeTurn.messageSent = true
          if (result.status === 'consumed' && !activeTurn.scheduledDelivery?.started) {
            if (activeTurn.scheduledDelivery) activeTurn.scheduledDelivery.finish()
            else removeActiveTurnOutputCallback()
            clearActiveUserTurn(sessionId, activeTurn)
          }
          return true
        })()
      : await conversationService.sendMessage(
      sessionId,
      content,
      message.attachments,
      {
        canSend: canSendInput,
        ...(beforeSend && { beforeSend }),
        messageUuid: activeTurn.expectedReplayUuid,
        ...(content.trim() === PLAN_EXECUTION_CONTINUE_MESSAGE
          ? { planExecution: activeTurn.planExecution === true } : {}),
        ...(ws.data.browserSessions && !desktopSlashCommand && message.replyAnchor === undefined
          ? { browserSessions: ws.data.browserSessions } : {}),
        ...(oneTurnUltracode ? { ultracode: true } : {}),
        ...(selectedCommand && { selectedCommand }),
        ...(message.expertise && { expertise: message.expertise }),
        onCommitted: () => {
          userMessageSent = true
          activeTurn.messageSent = true
          commitImReply(ws, activeTurn.expectedReplayUuid!, message.replyAnchor)
        },
      },
    )
    if (delivery && sent && activeTurn.messageSent && !activeUserTurns.has(sessionId)) return
    if (activeUserTurns.get(sessionId) !== activeTurn || activeTurn.cancelled) {
      if (sent === false) refuseSupersededCliInput(activeTurn)
      // Once onCommitted has run the SDK owns this turn and will still emit its
      // terminal result. Keep the completion callback long enough to consume
      // that boundary; only an admission revoked before the socket write is safe
      // to detach immediately.
      if (!activeTurn.messageSent) removeActiveTurnOutputCallback()
      discardTitle()
      if (!activeTurn.messageSent) {
        stopRuntimeStartedByCancelledAdmission(sessionId, activeTurn)
      }
      return
    }
    if (!sent) {
      removeActiveTurnOutputCallback()
      discardTitle()
      if (sent === false && rejectChangedAdmission()) return
      releaseUserTurnWithoutResult(sessionId, activeTurn)
      if (ownerChanged) rejectRuntimeProvider(ws, message.runtimeRequestId)
      sendMessage(ws, {
        type: 'error', replyAnchor: message.replyAnchor,
        message: ownerChanged ? RUNTIME_PROVIDER_UNAVAILABLE : 'CLI process is not running. The session may have ended or the process crashed.',
        code: ownerChanged ? 'USER_TURN_FAILED' : 'CLI_NOT_RUNNING',
        ...(ownerChanged ? { retryable: true } : {}),
        clientMessageId: sent === false ? unsentCliInputId(ws, activeTurn) : undefined,
      })
      sendMessage(ws, { type: 'status', state: 'idle' })
      failSessionChatActivity(sessionId)
      if (!collaboration) emitSessionTurnEvent({ type: 'output', sessionId, message: { type: 'result', is_error: true, result: ownerChanged ? RUNTIME_PROVIDER_UNAVAILABLE : 'CLI process is not running.' } })
      return
    }

    userMessageSent = true
    activeTurn.messageSent = true
    if (!collaboration) emitSessionTurnEvent({ type: 'input-committed', sessionId })
    // After the user's own words, so the lead weighs them first.
    if (!delivery) {
      void noteLeadUserMessage(sessionId, () =>
        activeUserTurns.get(sessionId) === activeTurn && !activeTurn.cancelled,
      ).catch(error =>
        console.error('[WS] cannot tell the lead about its stopped team members', error),
      )
    }
  } finally {
    if (!activeTurn.messageSent) await admission?.release()
  }
}

function failDeliveryTurn(sessionId: string, turn: ActiveUserTurnState, error: unknown): void {
  // Releasing admission can yield to Stop or a replacement. Only the owner of
  // the original thinking status can settle a definite refusal without a result.
  if (turn.messageSent || activeUserTurns.get(sessionId) !== turn) return
  releaseUserTurnWithoutResult(sessionId, turn)
  if (turn.cancelled) return
  failSessionChatActivity(sessionId)
  if (!(error instanceof ControlRequestOutcomeUnknownError)) {
    sendToSession(sessionId, { type: 'status', state: 'idle' })
  }
}

export async function submitSessionTurn(
  sessionId: string,
  content: string,
  options: { serverHost: string; serverPort: number; messageId: string; sourceSessionId: string; canSend?: () => boolean; beforeSend?: () => Promise<boolean> },
): Promise<{ status: 'queued' | 'consumed' }> {
  if (options.canSend && !options.canSend()) throw new Error('Session delivery was cancelled')
  if (hasPendingOrActiveUserTurn(sessionId) || hasInterruptedStartup(sessionId)) {
    throw new Error('Session already has an active turn')
  }
  let failure: string | undefined
  const connection = sessionTurnConnection(sessionId, options, message => {
    if (message.type === 'error') failure = message.message
  })
  const turn: ActiveUserTurnState = { messageSent: false, expectedReplayUuid: sessionMessageUuid(options.messageId) }
  try {
    await handleUserMessage(connection, { type: 'user_message', content }, turn, options)
  } catch (error) {
    failDeliveryTurn(sessionId, turn, error)
    throw error
  }
  if (!turn.messageSent) throw new Error(failure ?? 'Session turn was cancelled before delivery')
  if (!turn.collaborationAck) throw new Error('CLI did not acknowledge the session message')
  return { status: turn.collaborationAck }
}

function bindScheduledDelivery(
  sessionId: string,
  turn: ActiveUserTurnState,
  owner: ScheduledTaskProcess,
  removeOutput: () => void,
  onDispatch: TurnDelivery['onDispatch'],
): void {
  const { promise, resolve } = Promise.withResolvers<Record<string, any> | undefined>()
  const dispatch = {
    isCurrent: () => activeUserTurns.get(sessionId) === turn && owner.isCurrent(),
    completed: promise,
    exitedWithoutResult: false,
  }
  const onExit = () => {
    dispatch.exitedWithoutResult = true
    finish(turn.scheduledDelivery?.exitFailure)
    if (activeUserTurns.get(sessionId) === turn && !turn.cancelled) failSessionChatActivity(sessionId)
    releaseUserTurnWithoutResult(sessionId, turn)
  }
  function finish(message?: Record<string, any>) {
    owner.drained.removeEventListener('abort', onExit)
    removeOutput()
    resolve(message)
  }
  turn.messageSent = true
  turn.scheduledDelivery = { owner, started: false, consumed: false, finish }
  owner.drained.addEventListener('abort', onExit, { once: true })
  onDispatch?.(dispatch)
}

export async function submitScheduledTaskTurn(
  sessionId: string,
  content: string,
  options: TurnDelivery & { serverHost: string; serverPort: number; scheduledTask: ScheduledTaskMetadata },
): Promise<{ status: 'queued' | 'consumed' }> {
  if (options.signal?.aborted || (options.canSend && !options.canSend())) throw new Error('Scheduled delivery was cancelled')
  if (getSessionTurnState(sessionId) !== 'idle') throw new Error('Session already has an active turn')
  let failure: string | undefined
  const connection = sessionTurnConnection(sessionId, options, message => {
    if (message.type === 'error') failure = message.message
  })
  const turn: ActiveUserTurnState = {
    messageSent: false,
    expectedReplayUuid: sessionMessageUuid(options.messageId),
    scheduledTask: options.scheduledTask,
    scheduledResult: options.scheduledResult,
  }
  try {
    await handleUserMessage(connection, { type: 'user_message', content }, turn, options)
  } catch (error) {
    failDeliveryTurn(sessionId, turn, error)
    throw error
  }
  if (!turn.messageSent || !turn.collaborationAck) throw new Error(failure ?? 'CLI did not acknowledge the scheduled task')
  return { status: turn.collaborationAck }
}

function sessionTurnConnection(
  sessionId: string,
  endpoint: { serverHost: string; serverPort: number },
  observe?: (message: ServerMessage) => void,
): SessionConnection {
  return {
    data: { sessionId, connectedAt: Date.now(), channel: 'client', sdkToken: null, ...endpoint },
    send(data) {
      const message = JSON.parse(String(data)) as ServerMessage
      observe?.(message)
      sendToSession(sessionId, message)
      return 1
    },
    close() {},
  }
}

export function stopSessionTurn(sessionId: string): void {
  handleStopGeneration(sessionTurnConnection(sessionId, { serverHost: '127.0.0.1', serverPort: 0 }))
}

export function stopScheduledTaskTurn(sessionId: string, messageId: string): void {
  const turn = activeUserTurns.get(sessionId)
  if (!turn?.scheduledTask || turn.expectedReplayUuid !== sessionMessageUuid(messageId) || turn.cancelled) return
  stopSessionTurn(sessionId)
}

async function getCliDeliveryLaunch(sessionId: string) {
  const saved = await sessionService.getSessionLaunchInfo(sessionId)
  const binding = saved?.executionBinding
  if (binding && binding.driverId !== 'legacy-echoflow-runtime') {
    throw new ApiError(409, `The ${binding.engineId} runtime does not support CLI delivery receipts.`, 'SESSION_ENGINE_UNAVAILABLE')
  }
  return saved
}

function hasAccountOwner(runtime: RuntimeOverride | undefined) {
  return runtime?.requireAccount === true || runtime?.runtimeAccountRevision !== undefined
}

export async function getCollaborationRuntime(sessionId: string): Promise<SessionRuntimeSelection> {
  strictCollaborationRuntimeSessions.add(sessionId)
  const live = conversationService.getSessionRuntimeSelection(sessionId)
  let saved = live ? null : await getCliDeliveryLaunch(sessionId)
  const deferred = live && deferredRuntimeRestarts.get(sessionId)
  const owner = deferred ? deferred.liveOwner : runtimeOverrides.get(sessionId) ?? savedRuntimeSelection(saved)
  const parent = live ?? (owner && {
    providerId: owner.providerId, modelId: owner.modelId || 'default',
    ...(owner.effort ? { effortLevel: owner.effort } : {}),
    ...(owner.openAIFastMode !== undefined ? { openAIFastMode: owner.openAIFastMode } : {}),
  })
  if (!parent) {
    const { activeId } = await providerService.listProviders()
    return resolveSessionRuntime({ providerId: activeId }, { providerId: activeId, modelId: 'default' })
  }
  const runtime = await resolveSessionRuntime({}, parent)
  // Catalog resolution may have observed a different grant under the same ID.
  // Return the original selection object so its host-only revision survives.
  const { runtimeAccountRevision } = sessionRuntimeMetadata(runtime)
  if (!runtimeAccountRevision && !hasAccountOwner(owner)) return runtime
  // A deferred choice has already overwritten the launch metadata for the next turn.
  if (deferred && !owner?.runtimeAccountRevision) throw unavailableRuntimeProvider()
  if (live && !deferred) saved = await getCliDeliveryLaunch(sessionId)
  const expected = owner ?? savedRuntimeSelection(saved) ?? { providerId: runtime.providerId, modelId: runtime.modelId }
  const resolved = await resolveRuntimeProvider(expected, saved)
  if (typeof resolved === 'string' || !matchesRuntime(resolved, runtime) ||
      resolved.runtimeAccountRevision !== runtimeAccountRevision) throw unavailableRuntimeProvider()
  await rememberLegacyAccount(sessionId, resolved, saved)
  return runtime
}

export async function stopCollaborationRuntime(sessionId: string): Promise<void> {
  await enqueueRuntimeTransition(sessionId, async () => {
    const pendingStartup = sessionStartupPromises.get(sessionId)
    handleStopGeneration(sessionTurnConnection(sessionId, { serverHost: '127.0.0.1', serverPort: 0 }), { reapBackgroundTasks: true })
    await conversationService.stopSessionAndWait(sessionId, undefined, { requireExit: true })
    if (pendingStartup) {
      await pendingStartup.catch(() => undefined)
      await conversationService.stopSessionAndWait(sessionId, undefined, { requireExit: true })
    }
    const activeTurn = activeUserTurns.get(sessionId)
    if (activeTurn?.cancelled) releaseUserTurnWithoutResult(sessionId, activeTurn)
    endReplacedCliRun(sessionId)
    await emitAuthoritativeStoppedForActiveAgents(sessionId)
    await emitStoppedForNonAgentTasksAfterRuntimeExit(sessionId)
  })
}

export async function applyCollaborationRuntime(sessionId: string, selection: SessionRuntimeSelection): Promise<void> {
  await enqueueRuntimeTransition(sessionId, async () => {
    const launchInfo = await getCliDeliveryLaunch(sessionId)
    strictCollaborationRuntimeSessions.add(sessionId)
    if (getSessionTurnState(sessionId) !== 'idle') throw ApiError.conflict('Wait for the session to stop before changing its model')
    const runtime = await validateSessionRuntime(selection)
    const { runtimeAccountRevision } = sessionRuntimeMetadata(runtime)
    const prior = runtimeOverrides.get(sessionId) ?? savedRuntimeSelection(launchInfo)
    let override: RuntimeOverride = {
      providerId: runtime.providerId, modelId: runtime.modelId,
      ...(runtime.effortLevel ? { effort: runtime.effortLevel } : {}),
      ...(runtime.openAIFastMode !== undefined ? { openAIFastMode: runtime.openAIFastMode } : {}),
      ...(prior?.preserveProvider && { preserveProvider: false }),
    }
    if (runtimeAccountRevision || (hasAccountOwner(prior) && prior?.providerId === runtime.providerId)) {
      // A delegated model change cannot authorize a replacement account.
      const result = await normalizeRuntimeOverrideInput({ ...runtime, preserveProvider: true }, {
        sessionId, launchInfo, strict: true,
      })
      if (!result.ok || !runtimeAccountRevision || runtimeAccountRevision !== result.override.runtimeAccountRevision) {
        throw unavailableRuntimeProvider()
      }
      override = result.override
    }
    if (getSessionTurnState(sessionId) !== 'idle') throw ApiError.conflict('Session started while validating its model')
    // Resolve the durable destination before stopping anything; a missing session
    // must not look like a successfully acknowledged selection.
    await resolveRuntimeRestartWorkDir(sessionId)
    await conversationService.stopSessionAndWait(sessionId, undefined, { keepTeamWorkers: true, requireExit: true })
    endReplacedCliRun(sessionId)
    await persistSessionRuntimeConfig(sessionId, override)
    runtimeOverrides.set(sessionId, override)
    runtimeOverrideVersions.set(sessionId, (runtimeOverrideVersions.get(sessionId) ?? 0) + 1)
    deferredRuntimeRestarts.delete(sessionId)
    rejectedRuntimeConfigs.delete(sessionId)
    if (!await broadcastAppliedRuntimeConfig(sessionId)) throw unavailableRuntimeProvider()
  })
}

export function revokeSessionAdmissionsForMigration(): void {
  for (const turn of activeUserTurns.values()) {
    turn.cancelled = true
    turn.localController?.abort()
  }
  for (const timer of prewarmIdleTimers.values()) clearTimeout(timer)
  for (const timer of sessionCleanupTimers.values()) clearTimeout(timer)
  prewarmIdleTimers.clear()
  sessionCleanupTimers.clear()
  startupDeferredDisconnectCleanups.clear()
  for (const remove of sessionDisconnectWatchers.values()) remove()
  sessionDisconnectWatchers.clear()
  for (const tasks of activeAgentTasks.values()) {
    for (const task of tasks.values()) clearAgentStopFinalizationRetry(task)
  }
}

export async function drainSessionWritesForMigration(): Promise<void> {
  await Promise.allSettled([...runtimeTransitionPromises.values(), ...sessionStartupPromises.values()])
  await Promise.all([...taskNotificationPersistence.values()].flatMap(writes => [...writes.values()]))
}

export function isSessionTurnStopped(sessionId: string): boolean {
  return interruptedSessionChats.has(sessionId) || activeUserTurns.get(sessionId)?.cancelled === true
}

// Stop releases the input reservation before a pending spawn has returned.
// A background delivery must not inherit a manual startup's resume policy.
function hasInterruptedStartup(sessionId: string): boolean {
  return sessionStartupPromises.has(sessionId) && interruptedSessionChats.has(sessionId)
}

export function getSessionTurnState(sessionId: string): 'running' | 'blocked' | 'idle' {
  // A manual turn awaiting capacity owns its token, but must not make the
  // collaboration dispatcher treat an unadmitted worker as already running.
  if (sessionRewinds.has(sessionId) || activeUserTurns.get(sessionId)?.admissionPending || hasInterruptedStartup(sessionId)) return 'blocked'
  if (conversationService.getPendingPermissionRequests(sessionId).length > 0 ||
    computerUseApprovalService.getPendingRequests(sessionId).length > 0) return 'blocked'
  return hasPendingOrActiveUserTurn(sessionId) || activeCliRuns.has(sessionId) ? 'running' : 'idle'
}

const sessionTurnObservers = new Map<string, (message: any) => void>()

function bindSessionTurnObserver(sessionId: string): void {
  const previous = sessionTurnObservers.get(sessionId)
  if (previous) conversationService.removeOutputCallback(sessionId, previous)
  const callback = (message: any) => {
    // Reuse the session observer during prewarm. Replacing all output callbacks
    // here or on reconnect can drop a pending control response.
    if (prewarmPendingSessions.has(sessionId) || prewarmedSessions.has(sessionId)) {
      cacheSessionInitMetadata(sessionId, message)
      return
    }
    // The observer is independent of renderer subscriptions, so background
    // sessions keep their task/permission lifecycle when no page is open.
    const cliRunState = trackCliRunState(sessionId, message)
    if (!hasActiveClients(sessionId)) {
      const taskLifecycle = trackCliBackgroundTaskLifecycle(sessionId, message)
      stopLateAgentTaskIfRequested(sessionId, taskLifecycle)
      stopLateNonAgentTaskIfRequested(sessionId, taskLifecycle)
      closeLateNonAgentTaskAfterRuntimeExit(sessionId, taskLifecycle)
      closeStoppedAgentsAfterRuntimeExit(sessionId, message)
      // Renderer output reaches this through translateCliMessage. A delegated
      // worker starts with no page open, and its init is the only signal that
      // moves its title from the launch placeholder into the worktree transcript.
      cacheSessionInitMetadata(sessionId, message)
      if (!sessionStartupPromises.has(sessionId)) {
        refreshBackgroundTaskDisconnectCeiling(sessionId)
        // Control-only sessions never had a renderer disconnect. Observe their
        // completion after work actually starts; an initial idle frame must
        // not arm cleanup ahead of a side-question/Agent control request.
        if (!sessionDisconnectWatchers.has(sessionId) &&
          (cliRunState === 'running' || taskLifecycle?.running === true)) {
          watchTurnCompletionForCleanup(sessionId)
        }
      }
      if (!taskLifecycle?.suppressForward) {
        persistThenForwardCliMessage(sessionId, message, () => {})
      }
    }
    // Check ownership while the result's batch is known. The next result can
    // release the current worker before the observer microtask runs.
    if (message?.type === 'result' && !message.parent_tool_use_id) {
      const turn = activeUserTurns.get(sessionId)
      if (turn && belongsToEarlierInput(sessionId, turn, message)) return
    }
    queueMicrotask(() => {
      if (sessionTurnObservers.get(sessionId) === callback) {
        // A result and its scheduled-run record have independent write clocks.
        // Attach the host's attribution after all synchronous output listeners ran.
        const turn = scheduledTurnResults.get(message)
        emitSessionTurnEvent({
          type: 'output', sessionId, message,
          ...(turn?.sessionId === sessionId && turn.scheduledResult && { scheduledResult: true }),
        })
      }
    })
  }
  sessionTurnObservers.set(sessionId, callback)
  conversationService.onOutput(sessionId, callback)
}

function clearSessionTurnObserver(sessionId: string): void {
  const callback = sessionTurnObservers.get(sessionId)
  sessionTurnObservers.delete(sessionId)
  if (callback) conversationService.removeOutputCallback(sessionId, callback)
}

function clearActiveUserTurn(sessionId: string, activeTurn: ActiveUserTurnState): void {
  if (activeUserTurns.release(sessionId, activeTurn)) {
    const host = activeTurn.runtimeHost
    if (host && activeTurn.expectedReplayUuid) retireImReplyReceipt(sessionId, activeTurn.expectedReplayUuid)
    if (host?.hasSession(sessionId)) flushAntigravityConfig(host, sessionId)
    powerActivityClock.changed()
    refreshBackgroundTaskDisconnectCeiling(sessionId)
  }
}

function releaseUserTurnWithoutResult(sessionId: string, activeTurn: ActiveUserTurnState): void {
  if (activeUserTurns.get(sessionId) !== activeTurn) return
  clearActiveUserTurn(sessionId, activeTurn)
  scheduleDisconnectedSessionCleanupIfIdle(sessionId, activeTurn.runtimeHost)
}

function matchesActiveTurnReplay(activeTurn: ActiveUserTurnState, cliMsg: any): boolean {
  if (cliMsg?.type === 'system' && cliMsg.subtype === 'input_turn_start') {
    return !!activeTurn.expectedReplayUuid && inputTurnUuids(cliMsg)?.includes(activeTurn.expectedReplayUuid) === true
  }
  if (cliMsg?.type === 'system' && cliMsg.subtype === 'session_message_receipt' &&
    cliMsg.status === 'consumed' && cliMsg.source_uuid === activeTurn.expectedReplayUuid) return true
  return cliMsg?.type === 'user' &&
    cliMsg.isReplay === true &&
    typeof cliMsg.uuid === 'string' &&
    cliMsg.uuid === activeTurn.expectedReplayUuid
}

function matchesActiveTurnLocalCommand(
  activeTurn: ActiveUserTurnState,
  cliMsg: any,
): boolean {
  return Boolean(
    activeTurn.expectedLocalCommand &&
    isMatchingCurrentTurnLocalCommand(cliMsg, activeTurn.expectedLocalCommand),
  )
}

function addPendingInterruptedTurnResult(sessionId: string): void {
  pendingInterruptedTurnResults.set(
    sessionId,
    (pendingInterruptedTurnResults.get(sessionId) ?? 0) + 1,
  )
}

function removePendingInterruptedTurnResult(sessionId: string): void {
  const count = pendingInterruptedTurnResults.get(sessionId) ?? 0
  if (count <= 1) {
    pendingInterruptedTurnResults.delete(sessionId)
    return
  }
  pendingInterruptedTurnResults.set(sessionId, count - 1)
}

function forceStopSharedRuntimeForAgentCancellation(sessionId: string, keepTeamWorkers = false): void {
  const scheduled = activeUserTurns.get(sessionId)?.scheduledDelivery
  if (scheduled && !scheduled.owner.isCurrent()) return
  // A killed runtime cannot emit the foreground turn's interrupted result.
  // Remove that boundary before admitting a replacement (including a local
  // slash command), otherwise its result can be consumed as the dead turn's.
  pendingInterruptedTurnResults.delete(sessionId)
  runtimeExitStoppedSessions.add(sessionId)
  // Losing the CLI cannot confirm every shell descendant stopped: POSIX jobs
  // can create their own process groups, and Windows has no lifetime guard.
  runtimeExitFailedSessions.add(sessionId)
  // A shell or Agent may report its start after Stop. Its delayed fallback
  // owns the lead CLI only, even if a new team has since joined the session.
  const teamAfterStop = nonAgentStopRequestedSessions.has(sessionId) && listTeamPlanRuntimeParentIds().includes(sessionId)
  if (scheduled) {
    // Detach the lead synchronously and let the existing TERM/KILL sequence
    // escalate. Only the captured process's drain can release its execution lease.
    void conversationService.stopSessionAndWait(sessionId, undefined, { keepTeamWorkers: true })
      .catch(error => console.error('[WS] Scheduled CLI stop failed', error))
  } else if (keepTeamWorkers || teamAfterStop) conversationService.stopSession(sessionId, { keepTeamWorkers: true })
  else conversationService.stopSession(sessionId)
  forgetRuntimeInput(sessionId)
  activeCliRuns.delete(sessionId)
  cliRunsAwaitingBackgroundTasks.delete(sessionId)
  clearBackgroundTaskDisconnectCeiling(sessionId)
  cancelSessionDisconnectWatcher(sessionId)
  const stoppedTurn = activeUserTurns.get(sessionId)
  if (stoppedTurn?.messageSent || stoppedTurn?.cancelled) clearActiveUserTurn(sessionId, stoppedTurn)
  void emitStoppedForNonAgentTasksAfterRuntimeExit(sessionId).then(() => {
    scheduleDisconnectedSessionCleanupIfIdle(sessionId)
  })
}

function consumeInterruptedTurnResult(sessionId: string, cliMsg: any): boolean {
  if (!cliMsg || typeof cliMsg !== 'object' || cliMsg.type !== 'result') return false
  if (interruptedTurnResultMessages.get(cliMsg) === sessionId) return true
  if (!pendingInterruptedTurnResults.has(sessionId)) return false
  removePendingInterruptedTurnResult(sessionId)
  interruptedTurnResultMessages.set(cliMsg, sessionId)
  return true
}

function acknowledgeActiveTurnReplay(sessionId: string, cliMsg: any): boolean {
  const activeTurn = activeUserTurns.get(sessionId)
  const replayMatches = activeTurn && matchesActiveTurnReplay(activeTurn, cliMsg)
  const localCommandMatches = activeTurn && !pendingInterruptedTurnResults.has(sessionId)
    ? matchesActiveTurnLocalCommand(activeTurn, cliMsg)
    : false
  if (activeTurn && (replayMatches || localCommandMatches)) activeTurn.waitingAfterEarlierResult = false
  if (
    !activeTurn ||
    activeTurn.cancelled ||
    activeTurn.replacementAfterStop !== true ||
    activeTurn.sendStarted !== true ||
    (!replayMatches && !localCommandMatches)
  ) {
    return false
  }

  // The SDK preserves the outbound user-message UUID on normal replays. Pure
  // local slash commands instead expose their parsed command marker after the
  // interrupted result boundary. Either signal proves output now belongs to
  // this replacement turn.
  activeTurn.replacementAfterStop = false
  activeTurn.messageSent = true
  activeTurn.interruptBoundaryPending = false
  if (interruptedSessionChats.has(sessionId)) beginSessionChatActivity(sessionId)
  pendingInterruptedTurnResults.delete(sessionId)
  sessionStopRequested.delete(sessionId)
  agentStopRequestedSessions.delete(sessionId)
  nonAgentStopRequestedSessions.delete(sessionId)
  runtimeExitStoppedSessions.delete(sessionId)
  runtimeExitFailedSessions.delete(sessionId)
  return true
}

function stopRuntimeStartedByCancelledAdmission(
  sessionId: string,
  activeTurn: ActiveUserTurnState,
): void {
  if (
    activeTurn.cancelled &&
    !activeTurn.scheduledTask &&
    !activeUserTurns.has(sessionId) &&
    conversationService.hasSession(sessionId)
  ) {
    conversationService.stopSession(sessionId)
  }
}

function bindActiveUserTurnCompletion(
  ws: SessionConnection,
  sessionId: string,
  activeTurn: ActiveUserTurnState,
): () => void {
  const callback = (cliMsg: any) => {
    const isResult = cliMsg?.type === 'result'
    const stillOwnsTurn = activeUserTurns.get(sessionId) === activeTurn
    // A receipt can outlive ownership of the slot and precede the send result.
    // Keep it on the original input even after idle clears the executing batch.
    if (!activeTurn.messageSent && matchesActiveTurnReplay(activeTurn, cliMsg)) activeTurn.cliInputReplayed = true
    const scheduled = activeTurn.scheduledDelivery
    if (scheduled) {
      // A detached provider can publish a synthetic error before its CLI exits.
      if (!scheduled.owner.isCurrent()) {
        if (stillOwnsTurn && scheduled.consumed && isResult && !cliMsg.parent_tool_use_id && cliMsg.is_error === true) {
          scheduled.exitFailure = cliMsg
        }
        return
      }
      const uuid = activeTurn.expectedReplayUuid!
      if (inputTurnUuids(cliMsg)?.includes(uuid)) scheduled.started = true
      if (cliMsg?.type === 'system' && cliMsg.subtype === 'session_message_receipt' &&
        cliMsg.status === 'consumed' && !cliMsg.duplicate && typeof cliMsg.message_id === 'string' &&
        sessionMessageUuid(cliMsg.message_id) === uuid && (!cliMsg.source_uuid || cliMsg.source_uuid === uuid)) {
        scheduled.started = true
        scheduled.consumed = true
      }
      // A newer human turn may already own the slot. Never accept an
      // unscoped result for a displaced task, even after a prior receipt.
      if (isResult && (!scheduled.started || cliMsg.parent_tool_use_id || typeof cliMsg.is_error !== 'boolean')) return
      if (isResult && !stillOwnsTurn) {
        const input = getResultInput(sessionId, cliMsg)
        if (input?.consumedTurnUuid !== uuid && !input?.replyUuids.includes(uuid)) return
      }
    }
    const runtimeExit = isRuntimeExitResult(sessionId, cliMsg)
    const interruptedResult = !runtimeExit && consumeInterruptedTurnResult(sessionId, cliMsg)
    const earlierInput = isResult && belongsToEarlierInput(sessionId, activeTurn, cliMsg)
    if (earlierInput) {
      if (scheduled) return
      if (stillOwnsTurn) activeTurn.waitingAfterEarlierResult = true
      if (stillOwnsTurn && sessionStopRequested.has(sessionId) && activeTurn.messageSent && !activeTurn.collaborationAck) {
        // A late start can reveal that Stop interrupted the earlier input.
        activeTurn.cancelled = false
        activeTurn.replacementAfterStop = true
        activeTurn.interruptBoundaryPending = false
      }
      // The CLI interrupt dequeues inbox deliveries, but leaves ordinary input queued.
      if (!(stillOwnsTurn && interruptedResult && activeTurn.cancelled && activeTurn.collaborationAck)) return
    }
    if (isResult && !earlierInput && activeTurn.scheduledTask) {
      scheduledTurnResults.set(cliMsg, {
        sessionId, metadata: activeTurn.scheduledTask, scheduledResult: activeTurn.scheduledResult,
      })
    }
    if (activeTurn.cancelled) {
      if (!isResult || (stillOwnsTurn && interruptedResult && pendingInterruptedTurnResults.has(sessionId))) return
    } else {
      acknowledgeActiveTurnReplay(sessionId, cliMsg)
      if (!runtimeExit && (activeTurn.replacementAfterStop || (interruptedResult && (!scheduled || stillOwnsTurn)))) return
      if (stillOwnsTurn) mobileActivityClock.progress(sessionId)
      if (!isResult || (!activeTurn.messageSent && !cliMsg.is_error)) return
    }

    // Legacy runtimes may complete without publishing any consumed UUIDs.
    if (activeTurn.expectedReplayUuid) retireImReplyReceipt(sessionId, activeTurn.expectedReplayUuid)
    if (scheduled) scheduled.finish(scheduled.consumed ? cliMsg : undefined)
    else conversationService.removeOutputCallback(sessionId, callback)
    if (!stillOwnsTurn) return
    settleSessionChatActivity(sessionId, cliMsg)
    clearActiveUserTurn(sessionId, activeTurn)
    if (!activeTurn.cancelled) clearPrewarmState(sessionId)
    applyDeferredPermissionModeAfterActiveTurn(ws, sessionId)
    applyDeferredRuntimeRestartAfterActiveTurn(ws, sessionId)
  }

  conversationService.onOutput(sessionId, callback)
  return () => conversationService.removeOutputCallback(sessionId, callback)
}

function shouldDeferRuntimeRestartForActiveTurn(sessionId: string): boolean {
  const activeTurn = activeUserTurns.get(sessionId)
  // sendMessage can await input preparation before committing to its runtime owner.
  return activeTurn?.sendStarted === true || activeTurn?.messageSent === true
}

function ownerBeforeRestart(sessionId: string, previous: RuntimeOverride | undefined, info: SessionLaunchInfo | null) {
  const pending = deferredRuntimeRestarts.get(sessionId)
  return pending ? pending.liveOwner : previous ?? savedRuntimeSelection(info)
}

function applyDeferredPermissionModeAfterActiveTurn(
  ws: SessionConnection,
  sessionId: string,
): void {
  const deferredMode = deferredPermissionModes.get(sessionId)
  if (!deferredMode) return

  deferredPermissionModes.delete(sessionId)
  void enqueueRuntimeTransition(sessionId, async () => {
    if (!conversationService.hasSession(sessionId)) return
    await applyPermissionModeToActiveSession(ws, sessionId, deferredMode)
  })
}

function applyDeferredRuntimeRestartAfterActiveTurn(
  ws: SessionConnection,
  sessionId: string,
): void {
  const deferred = deferredRuntimeRestarts.get(sessionId)
  const deferredCliRuntime = deferredCliRuntimeRestarts.get(sessionId)
  if (!deferred && !deferredCliRuntime) return
  if (deferred?.queued || (deferred?.waitForInput && !activeUserTurns.has(sessionId))) return
  if (shouldDeferRuntimeRestartForActiveTurn(sessionId)) return

  // A replay already in the transition queue can still replace this request.
  // Keep the pending restart visible until its own transition actually runs.
  if (deferred) deferred.queued = true
  deferredCliRuntimeRestarts.delete(sessionId)
  const lifetime = holdRuntimeSession(sessionId)
  void enqueueRuntimeTransition(sessionId, async () => {
    if (!lifetime.current()) return
    const pending = deferredRuntimeRestarts.get(sessionId)
    const modelSelection = pending && pending === deferred && runtimeOverrides.get(sessionId) === pending.runtime &&
      !rejectedRuntimeConfigs.has(sessionId) ? pending : undefined
    if (pending && pending === deferred) deferredRuntimeRestarts.delete(sessionId)
    const cliSelection = deferredCliRuntime?.runtimeId === cliRuntimeOverrides.get(sessionId)
      ? deferredCliRuntime : undefined
    if (!modelSelection && !cliSelection) return
    if (!conversationService.hasSession(sessionId)) {
      if (cliSelection) {
        await commitCliRuntime(sessionId, cliSelection.runtimeId, lifetime.current)
        if (!lifetime.current()) return
        rejectedCliRuntimeConfigs.delete(sessionId)
        sendToSession(sessionId, { type: CLI_RUNTIME_APPLIED_EVENT, cliRuntimeId: cliSelection.runtimeId })
      }
      if (modelSelection?.runtime.preserveProvider && !modelSelection.waitForInput) {
        await broadcastAppliedRuntimeConfig(sessionId, { request: modelSelection.request })
      }
      return
    }
    const request = modelSelection?.request
    await restartSessionWithRuntimeConfig(ws, sessionId, { errorRecipient: cliSelection?.requester ?? request?.requester, request })
  }).catch((error) => {
    if (!lifetime.current()) return
    if (deferredCliRuntime) rejectedCliRuntimeConfigs.set(sessionId, 'The CLI runtime selection could not be applied.')
    console.error(`[WS] Failed to apply deferred runtime for ${sessionId}:`, error)
    sendRuntimeTransitionError(deferredCliRuntime?.requester ?? deferred?.request?.requester ?? ws,
      'Unable to apply the deferred runtime selection.', 'CLI_RESTART_FAILED', deferred?.request)
  }).finally(lifetime.release)
}

async function handleDesktopClearCommand(
  ws: SessionConnection,
  replyAnchor?: string | null,
  clearRequestId?: string,
) {
  cancelPlanApprovals(ws.data.sessionId)
  const turnToCancel = activeUserTurns.get(ws.data.sessionId)
  if (turnToCancel) {
    turnToCancel.cancelled = true
    turnToCancel.localController?.abort()
  }
  await enqueueRuntimeTransition(ws.data.sessionId, () =>
    performDesktopClearCommand(ws, turnToCancel, replyAnchor, clearRequestId),
  )
}

async function performDesktopClearCommand(
  ws: SessionConnection,
  turnToCancel: ActiveUserTurnState | undefined,
  replyAnchor?: string | null,
  clearRequestId?: string,
) {
  const { sessionId } = ws.data
  const native = ws.data.runtimeHost?.driverOf(sessionId) === 'dsh-native'
  const launchInfo = conversationService.hasSession(sessionId) ? null : await sessionService.getSessionLaunchInfo(sessionId)
  if (!ws.data.nativeAgentNode && (native || launchInfo?.executionBinding?.driverId === 'dsh-native')) {
    sendMessage(ws, { type: 'error', message: 'This session requires the local desktop.', code: 'SESSION_ENGINE_UNAVAILABLE', clearRequestId })
    sendMessage(ws, { type: 'status', state: 'idle' })
    return
  }

  const workDir = conversationService.getSessionWorkDir(sessionId)
  const permissionMode = conversationService.hasSession(sessionId)
    ? conversationService.getSessionPermissionMode(sessionId)
    : undefined
  const agentTasks = [...(activeAgentTasks.get(sessionId)?.values() ?? [])]
  markActiveAgentsStopping(sessionId)
  sessionClearInProgress.add(sessionId)
  if (turnToCancel) clearActiveUserTurn(sessionId, turnToCancel)
  const activeTitleState = sessionTitleState.get(sessionId)
  if (activeTitleState) activeTitleState.activeTurn = undefined
  const pendingStartup = sessionStartupPromises.get(sessionId)
  forgetRuntimeInput(sessionId)
  conversationService.stopSession(sessionId)
  // Clearing the lead's context ends its reviewed team for good.
  void endTeamsForParent(sessionId).catch(error => console.error(`[WS] Failed to end the cleared session's team: ${error}`))
  pendingInterruptedTurnResults.delete(sessionId)
  // Clearing replaces the transcript, so do not enqueue terminal bookends that
  // could finish after the replacement write and repopulate the cleared file.
  // Detach callbacks before clearing, then archive the captured remote handles
  // on an independent bounded retry path after the transcript replacement.
  conversationService.clearOutputCallbacks(sessionId)
  clearPrewarmState(sessionId)

  if (pendingStartup) {
    await pendingStartup.catch(() => undefined)
    // The startup may have created a runtime after the first stopSession call.
    // Keep the clear transition locked until that stale admission is drained.
    conversationService.stopSession(sessionId)
    conversationService.clearOutputCallbacks(sessionId)
    clearPrewarmState(sessionId)
  }

  let resume: ServerMessage | undefined
  try {
    const host = ws.data.runtimeHost
    const runtime = host?.hasSession(sessionId) ? host.getSession(sessionId) : undefined
    if (runtime) {
      await host?.closeSession(sessionId, true)
      resume = { type: native ? 'native_agent_session' : 'antigravity_session', state: 'resume', modelId: runtime.modelId }
    } else {
      // /clear can enter the transition queue before the reconnect read finishes.
      // Preserve an already identified owner even if its provider has since gone.
      const known = runtimeOverrides.get(sessionId)
      const saved = launchInfo ?? await sessionService.getSessionLaunchInfo(sessionId)
      if (saved?.runtimeProviderId && saved.runtimeAccountRevision === undefined && saved.runtimePreserveProvider !== false &&
          (!saved.executionBinding || saved.executionBinding.driverId === 'legacy-echoflow-runtime')) {
        const stored = known ? { runtime: known } : await readRuntimeProvider(savedRuntimeSelection(saved)!, saved)
        const account = typeof stored === 'object' ? stored.runtime : undefined
        if (account?.providerId === saved.runtimeProviderId && account.runtimeAccountRevision) {
          await persistLegacyAccount(sessionId, account, saved)
        }
      }
    }
    await sessionService.clearSessionTranscript(sessionId, workDir || undefined, permissionMode)
  } catch (err) {
    sessionClearInProgress.delete(sessionId)
    resumeAgentFinalizationAfterFailedClear(sessionId, agentTasks)
    runtimeExitStoppedSessions.add(sessionId)
    await emitStoppedForNonAgentTasksAfterRuntimeExit(sessionId)
    const errMsg = err instanceof Error ? err.message : String(err)
    for (const client of activeSessions.get(sessionId) ?? []) {
      sendMessage(client, {
        type: 'error', message: errMsg, code: 'SESSION_CLEAR_FAILED',
        ...(client === ws && { replyAnchor, clearRequestId }),
      })
    }
    sendToSession(sessionId, { type: 'status', state: 'idle' })
    return
  }

  // The transcript is committed. A failed notification cannot undo that write.
  try {
    ws.data.browserSessions?.forget(sessionId)
    if (resume) sendToSession(sessionId, resume)
  } catch (error) {
    console.error('[WS] Failed to notify clients after clearing the transcript:', error)
  }

  sessionTranscriptEpochs.set(
    sessionId,
    (sessionTranscriptEpochs.get(sessionId) ?? 0) + 1,
  )

  clearAgentRuntimeState(sessionId)
  taskNotificationPersistence.delete(sessionId)
  sessionSlashCommands.delete(sessionId)
  sessionTitleState.delete(sessionId)
  cleanupStreamState(sessionId)
  sessionClearInProgress.delete(sessionId)

  // The transcript change is shared. Only the original connection can
  // acknowledge this specific request, even if another client reuses the ID.
  for (const client of activeSessions.get(sessionId) ?? []) {
    sendMessage(client, {
      type: 'system_notification', subtype: 'session_cleared', message: 'Conversation cleared',
      clearRequestId: client === ws ? clearRequestId : undefined,
    })
  }
  sendToSession(sessionId, {
    type: 'message_complete',
    usage: { input_tokens: 0, output_tokens: 0 },
  })
  void stopAgentsForSessionClear(sessionId, agentTasks).then((agentStopResults) => {
    agentStopResults.forEach((stopped, index) => {
      if (stopped) return
      const task = agentTasks[index]
      if (!task) return
      sendToSession(sessionId, {
        type: 'background_task_stop_failed',
        taskId: task.taskId,
        message: 'Conversation cleared, but one or more background Agents could not be fully stopped.',
      })
    })
  })
}

async function handlePrewarmSession(ws: SessionConnection) {
  const { sessionId } = ws.data
  if (isSideChatId(sessionId)) return
  if (conversationService.hasSession(sessionId) || sessionStartupPromises.has(sessionId)) {
    return
  }

  const launchInfo = await sessionService.getSessionLaunchInfo(sessionId).catch(() => null)

  // Re-check after async gap: a user_message may have arrived during the await
  // and already started (or is starting) the CLI session. If so, skip prewarm
  // entirely — the user turn owns this session now, and calling markPrewarmed()
  // would arm an idle timer that later kills the active conversation.
  if (conversationService.hasSession(sessionId) || sessionStartupPromises.has(sessionId)) {
    return
  }

  if ((launchInfo?.executionBinding && launchInfo.executionBinding.driverId !== 'legacy-echoflow-runtime') ||
      runtimeTransitionPromises.has(sessionId) || rejectedCliRuntimeConfigs.has(sessionId)) return
  if (launchInfo?.repository) {
    console.log(`[WS] Skipping prewarm for pending repository launch session ${sessionId}`)
    return
  }

  prewarmPendingSessions.add(sessionId)
  void ensureCliSessionStarted(ws, sessionId, 'prewarm_session')
    .then(() => {
      const stillPending = prewarmPendingSessions.delete(sessionId)
      if (!stillPending) return
      // Safety: if a user message arrived and claimed this session while we
      // were waiting for startup, do NOT arm the prewarm idle timer — the
      // session is now owned by the user conversation, not prewarm. Use the
      // turn-registered check (not messageSent) so the CLI-startup window is
      // covered: in the concurrent race the turn is registered but messageSent
      // is still false when this .then runs, which made the old guard dead code.
      if (hasPendingOrActiveUserTurn(sessionId)) {
        return
      }
      // A buffered init belongs to the same prewarm as a live init.
      markPrewarmed(sessionId)
      for (const msg of conversationService.getRecentSdkMessages(sessionId)) {
        cacheSessionInitMetadata(sessionId, msg)
      }
    })
    .catch((err) => {
      prewarmPendingSessions.delete(sessionId)
      console.warn(
        `[WS] Prewarm failed for ${sessionId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
    })
}

const EXIT_PLAN_MODE_TOOL_NAME = 'ExitPlanMode'

type ApprovalTarget = {
  requestId: string
  requestInstanceId?: string
  toolName: string
  // Legacy pending records share their input object across projections.
  legacyInput?: object
}

type PlanApproval = ApprovalTarget & {
  started: boolean
  controller: AbortController
  turn?: ActiveUserTurnState
  waitingInput?: boolean
  otherAttempts?: Map<SessionConnection, string>
}
// Only a plan transition has a continuation that Stop or teardown can revoke.
type ApprovalTransition = PlanApproval | (ApprovalTarget & { uncertain: true })
const approvalTransitions = new Map<string, Map<string, ApprovalTransition>>()

function cancelPlanApprovals(sessionId: string, except?: PlanApproval) {
  for (const approval of approvalTransitions.get(sessionId)?.values() ?? []) {
    if ('controller' in approval && approval !== except) approval.controller.abort()
  }
}

function hasUnsettledApprovalTransition(sessionId: string): boolean {
  const transitions = approvalTransitions.get(sessionId)
  if (!transitions) return false
  // A plan restart can outlive the prompt. Once the SDK settles an uncertain
  // answer, its replay guard alone must not keep the session busy for rewind.
  for (const [requestId, approval] of transitions) {
    if ('controller' in approval && runtimeTransitionPromises.has(sessionId)) return true
    if (conversationService.hasPendingPermissionRequest(sessionId, requestId)) return true
  }
  return false
}

function pendingPermissionRequest(sessionId: string, requestId: string) {
  return conversationService.getPendingPermissionRequests(sessionId, true)
    .find(request => request.requestId === requestId)
}

function isPendingApproval(sessionId: string, target: ApprovalTarget): boolean {
  return pendingPermissionTool(sessionId, target) === target.toolName &&
    (!target.legacyInput || pendingPermissionRequest(sessionId, target.requestId)?.input === target.legacyInput)
}

function currentApprovalTransition(sessionId: string, requestId: string) {
  const transition = approvalTransitions.get(sessionId)?.get(requestId)
  return transition && isPendingApproval(sessionId, transition) ? transition : undefined
}

function isPermissionSubmitting(sessionId: string, requestId: string): boolean {
  return conversationService.isPermissionResponsePending(sessionId, requestId) ||
    currentApprovalTransition(sessionId, requestId) !== undefined
}

// Pending projections reuse the original input object. A replacement request
// gets a new input even if its session and request IDs are reused.
const rejectedAttachments = new WeakMap<object, { sessionId: string; requestId: string; attemptId: string }>()
const rejectedPlanAttempts = new WeakMap<object, {
  sessionId: string
  requestId: string
  requestInstanceId?: string
  ids: string[]
}>()

function rejectedPlanAttemptIds(sessionId: string, request: PendingPermissionRequest) {
  const receipt = rejectedPlanAttempts.get(request.input)
  if (receipt?.sessionId === sessionId && receipt.requestId === request.requestId &&
      receipt.requestInstanceId === request.requestInstanceId) return receipt.ids
}

function imReplyOwner(ws: SessionConnection): string | undefined {
  return ws.data.powerActivityLeaseAuthorized ? ws.data.replyOwner : undefined
}

function commitImReply(ws: SessionConnection, messageUuid: string, replyAnchor: string | null | undefined): void {
  if (replyAnchor === undefined) return
  const message: ImReplyReceipt = { type: 'input_committed', messageUuid, replyAnchor }
  const { sessionId } = ws.data
  const owner = imReplyOwner(ws)
  if (!owner) {
    sendMessage(ws, message)
    return
  }
  let receipts = imReplyReceipts.get(sessionId)
  if (!receipts) imReplyReceipts.set(sessionId, receipts = new Map())
  if (receipts.size >= MAX_IM_REPLY_RECEIPTS_PER_SESSION) receipts.delete(receipts.keys().next().value!)
  receipts.set(message.messageUuid, { owner, message })
  for (const client of activeSessions.get(sessionId) ?? []) {
    if (imReplyOwner(client) === owner) sendMessage(client, message)
  }
}

function retireImReplyReceipt(sessionId: string, messageUuid: string): void {
  const receipts = imReplyReceipts.get(sessionId)
  if (receipts?.delete(messageUuid) && receipts.size === 0) imReplyReceipts.delete(sessionId)
}

function syncPermissionRequests(ws: SessionConnection, mode: 'full' | 'snapshot' = 'full'): void {
  const { sessionId } = ws.data
  const replay = mode === 'full'
  if (replay) ws.data.collidingPermissionIds?.clear()
  if (replay && ws.data.browserSessions) {
    sendMessage(ws, { type: 'browser_activity', sessionId, activities: ws.data.browserSessions.snapshot(sessionId) })
  }
  const runtimeIds: string[] = []
  if (ws.data.clientKind !== 'pet') {
    for (const { event, turnId, origin } of ws.data.runtimeHost?.pendingApprovals(sessionId) ?? []) {
      if (replay) sendMessage(ws, runtimeTurnMessage(event, turnId, origin))
      const permission = runtimePermissionMessage(event, turnId)
      if (permission?.type === 'permission_request') {
        if (replay) sendMessage(ws, permission)
        runtimeIds.push(permission.requestId)
      }
    }
  }
  const executingInput = hasStoppedTurnBoundary(sessionId) ? undefined : executingInputUuids.get(sessionId)
  if (replay) replayInputTurn(ws, executingInput)
  const toolIds = replay
    ? replayPendingPermissionRequests(ws, sessionId)
    : conversationService.getPendingPermissionRequests(sessionId).map(request => request.requestId)
  const computerUseRequestIds = replay
    ? replayPendingComputerUsePermissionRequests(ws, sessionId)
    : computerUseApprovalService.getPendingRequests(sessionId).map(request => request.requestId)
  sendMessage(ws, {
    type: 'permission_requests_snapshot',
    toolRequestIds: [...toolIds, ...runtimeIds],
    computerUseRequestIds,
    turnActive: runtimeIds.length > 0 || Boolean(executingInput) || hasLiveUserTurnForClient(sessionId),
  })
}

function replayInputTurn(ws: SessionConnection, executingInput: ExecutingInput | undefined) {
  const { sessionId } = ws.data
  let messageUuids = executingInput?.replyUuids ?? []
  const owner = imReplyOwner(ws)
  if (owner) {
    const turn = activeUserTurns.get(sessionId)
    for (const receipt of imReplyReceipts.get(sessionId)?.values() ?? []) {
      if (receipt.owner !== owner) continue
      sendMessage(ws, receipt.message)
      // Bound runtimes replay a single prompt and have no CLI input batch.
      if (turn?.runtimeHost && !turn.cancelled && turn.expectedReplayUuid === receipt.message.messageUuid) {
        messageUuids = [receipt.message.messageUuid]
      }
    }
  }
  sendMessage(ws, { type: 'input_turn_snapshot', messageUuids })
}

export async function notifyNativeAgentExit(sessionId: string) {
  if (sessionClearInProgress.has(sessionId)) return
  // An authorization change can close the worker while configuration is queued.
  while (runtimeTransitionPromises.has(sessionId)) {
    await runtimeTransitionPromises.get(sessionId)?.catch(() => {})
  }
  for (const client of activeSessions.get(sessionId) ?? []) {
    if (client.data.nativeAgentNode) void syncCliRuntime(client, true)
  }
}

async function syncCliRuntime(ws: SessionConnection, nativeExit = false): Promise<void> {
  const { sessionId, clientRegistration } = ws.data
  const connected = () => ws.data.clientRegistration === clientRegistration && activeSessions.get(sessionId)?.has(ws)
  const selection = runtimeOverrides.get(sessionId)
  const version = runtimeOverrideVersions.get(sessionId)
  const changePending = hasRuntimeChange(sessionId) || deferredCliRuntimeRestarts.has(sessionId)
  try {
    const running = conversationService.hasSession(sessionId)
    const launchInfo = running ? null : await sessionService.getSessionLaunchInfo(sessionId)
    if (!connected()) return
    const binding = launchInfo?.executionBinding
    if (nativeExit && (binding?.driverId !== 'dsh-native' || ws.data.runtimeHost?.hasSession(sessionId) ||
        sessionClearInProgress.has(sessionId) || ws.data.nativeSelectionFailed)) return
    if (binding?.driverId === 'dsh-native') {
      const active = ws.data.runtimeHost?.hasSession(sessionId)
      const history = launchInfo?.[runtimeTranscriptVersion] ? launchInfo[nativeHistory] : undefined
      const pending = history?.staged ?? (history?.last && !terminalDelivery(history.last.state) ? history.last.messageUuid : undefined)
      sendMessage(ws, {
        type: 'native_agent_session', state: active ? 'active' : 'resume',
        ...(!active && ws.data.nativeAgentNode && validNativeUuid(pending) && { pendingMessageUuid: pending }),
        providerId: binding.providerId, modelId: binding.modelId, workDir: binding.cwd,
      })
      return
    }
    if (rejectedCliRuntimeConfigs.get(sessionId) === NATIVE_OPEN_FAILED) {
      sendMessage(ws, { type: 'native_agent_session', state: 'failed', repositoryLaunch: true })
      return
    }
    // The send gate belongs to the session, so every window must see the same failure.
    if (rejectedCliRuntimeConfigs.get(sessionId) === ANTIGRAVITY_OPEN_FAILED) {
      sendMessage(ws, { type: 'antigravity_session', state: 'failed', repositoryLaunch: true })
      return
    }
    const live = conversationService.hasSession(sessionId)
    const cliRuntimeId = live ? conversationService.getSessionCliRuntimeId(sessionId) : launchInfo?.cliRuntimeId
    // A switch can bump the version before the read starts. A model-only change also bumps it,
    // so discard a saved pin only when it conflicts with the selected CLI.
    const selectedCli = cliRuntimeOverrides.get(sessionId)
    const stalePin = !live && selectedCli !== undefined && selectedCli !== cliRuntimeId &&
      (changePending || version !== runtimeOverrideVersions.get(sessionId))
    if (cliRuntimeId && !stalePin) sendMessage(ws, { type: CLI_RUNTIME_APPLIED_EVENT, cliRuntimeId })
    if (hasRuntimeChange(sessionId) && launchInfo?.executionBinding?.driverId !== 'antigravity-acp') return
    if (!binding || binding.driverId === 'legacy-echoflow-runtime') {
      if (rejectedRuntimeConfigs.get(sessionId) === RUNTIME_PROVIDER_UNAVAILABLE) {
        sendError(ws, RUNTIME_PROVIDER_UNAVAILABLE, 'RUNTIME_CONFIG_INVALID')
        return
      }
      const { stored, saved } = await readCliRuntime(sessionId, selection, running, launchInfo)
      const runtime = typeof stored === 'object' ? stored.runtime : stored
      // An explicit change during either read sends its own acknowledgement.
      // Another window restoring the same account does not change the version.
      if (runtime && connected() && running === conversationService.hasSession(sessionId) &&
          version === runtimeOverrideVersions.get(sessionId) && !hasRuntimeChange(sessionId) &&
          !deferredRuntimeRestarts.has(sessionId) && !rejectedRuntimeConfigs.has(sessionId)) {
        const current = runtimeOverrides.get(sessionId)
        if (current !== selection && (selection || !current || typeof runtime === 'string' ||
            !matchesRuntime(runtime, current) || current.providerBinding !== runtime.providerBinding ||
            current.runtimeAccountRevision !== runtime.runtimeAccountRevision)) return
        // An old ordinary selection can still be recovered on explicit replay.
        if (runtime === 'missing') return
        if (runtime === 'invalid' || !matchesRuntimeOwner(sessionId, runtime, running, launchInfo)) {
          if (runtime === 'invalid' || runtime.preserveProvider || !running || liveRuntimeSelection(sessionId)) rejectRuntimeProvider(ws)
          return
        }
        if (!current && runtime.preserveProvider) runtimeOverrides.set(sessionId, runtime)
        if (typeof stored === 'object' && stored.account) {
          try {
            // Mark legacy ownership even after sign-out. A later deletion must
            // not make this session eligible for ordinary default recovery.
            await rememberLegacyAccount(sessionId, runtime, saved)
            if (!await providerCanRunModel(stored.account, runtime.modelId)) throw unavailableRuntimeProvider()
          } catch {
            if (connected() && version === runtimeOverrideVersions.get(sessionId) &&
                !hasRuntimeChange(sessionId)) rejectRuntimeProvider(ws)
            return
          }
          if (!connected() || runtimeTransitionPromises.has(sessionId) ||
              version !== runtimeOverrideVersions.get(sessionId) || rejectedRuntimeConfigs.has(sessionId) ||
              running !== conversationService.hasSession(sessionId) || !matchesRuntimeOwner(sessionId, runtime, running, saved)) return
          // Only the first verified restore can establish an implicit owner.
          // A later sync after another window's change cannot replace it.
          if (!confirmedRuntimeRequests.has(ws)) {
            confirmedRuntimeRequests.set(ws, { version: version ?? 0, runtime })
          }
        }
        sendMessage(ws, appliedRuntimeConfig(sessionId, runtime))
      }
    }
    if (!launchInfo || ws.data.clientKind === 'pet') return
    if (binding?.driverId === 'antigravity-acp') {
      const active = ws.data.runtimeHost?.hasSession(sessionId) ? ws.data.runtimeHost.getSession(sessionId) : undefined
      sendMessage(ws, {
        type: 'antigravity_session', state: active ? 'active' : 'resume', modelId: active?.modelId ?? binding.modelId,
        ...(active && deferredAntigravity.has(sessionId) && { configStatus: 'deferred' as const }),
        ...(ws.data.localRuntimeControl && { workDir: binding.cwd }),
        image: active?.capabilities.prompt.image.state === 'native', snapshot: active?.snapshot,
      })
    } else if (ws.data.localRuntimeControl && !cliRuntimeId && !binding && !launchInfo.transcriptMessageCount &&
        !isSideChatId(sessionId) && !activeUserTurns.has(sessionId)) {
      if (antigravityInstallation(ws.data.runtimeHost).executablePath) {
        sendMessage(ws, { type: 'antigravity_session', state: 'available', repositoryLaunch: true })
      }
      if (await ws.data.nativeAgentNode?.() && connected() &&
          !runtimeTransitionPromises.has(sessionId) && !ws.data.runtimeHost?.hasSession(sessionId) &&
          !activeUserTurns.has(sessionId) && !conversationService.hasSession(sessionId)) {
        sendMessage(ws, { type: 'native_agent_session', state: 'available', repositoryLaunch: true })
      }
    }
  } catch {
    // An unreadable transcript must not prevent reconnecting.
  }
}

function sendApprovalError(ws: SessionConnection, message: Extract<ServerMessage, { type: 'error' }>): void {
  const { sessionId } = ws.data
  const { requestId, requestInstanceId, inputAttemptId } = message
  if (!requestId) return sendMessage(ws, message)
  // Model validation coalesces other clients' decisions. Only a definite
  // refusal can release them, even if a different socket now owns the chat.
  const refused = message.permissionType === 'tool' && message.approvalOutcome === 'rejected'
  const transition = refused && message.code !== 'MIGRATION_IN_PROGRESS'
    ? currentApprovalTransition(sessionId, requestId) : undefined
  const attempts = transition && 'controller' in transition && transition.requestInstanceId === requestInstanceId
    ? transition.otherAttempts : undefined
  if (refused && (inputAttemptId || attempts?.size)) {
    const rejected = new Set(inputAttemptId ? [inputAttemptId] : [])
    for (const id of attempts?.values() ?? []) rejected.add(id)
    if (attempts?.size) message = { ...message, rejectedInputAttemptIds: [...rejected] }
    const request = pendingPermissionRequest(sessionId, requestId)
    if (request?.toolName === EXIT_PLAN_MODE_TOOL_NAME && request.requestInstanceId === requestInstanceId) {
      const previous = rejectedPlanAttemptIds(sessionId, request) ?? []
      rejectedPlanAttempts.set(request.input, {
        sessionId, requestId, requestInstanceId, ids: [...new Set([...previous, ...rejected])].slice(-256),
      })
    }
  }
  sendMessage(ws, message)
  for (const client of activeSessions.get(sessionId) ?? []) {
    if (client === ws) continue
    const attempt = attempts?.get(client)
    sendMessage(client, attempt ? { ...message, inputAttemptId: attempt } : message)
  }
}

function recordRejectedAttachment(
  sessionId: string,
  message: Extract<ClientMessage, { type: 'permission_response' }>,
  input?: object,
): string | undefined {
  const attemptId = message.attachmentAttemptId
  if (!attemptId || typeof attemptId !== 'string' || attemptId.length > 128) return
  if (input) rejectedAttachments.set(input, { sessionId, requestId: message.requestId, attemptId })
  return attemptId
}

function pendingPermissionTool(sessionId: string, message: { requestId: string; requestInstanceId?: string }) {
  return conversationService.getPendingPermissionToolName(sessionId, message.requestId, message.requestInstanceId)
}

function finalizePermissionResponse(
  ws: SessionConnection,
  message: Extract<ClientMessage, { type: 'permission_response' }>,
  target: ApprovalTarget,
  contentBlocks?: Parameters<typeof conversationService.respondToPermission>[8],
): boolean {
  const { sessionId } = ws.data
  if (!isPendingApproval(sessionId, target)) return false
  const resolved = contentBlocks || message.requestInstanceId !== undefined
    ? conversationService.respondToPermission(
        sessionId,
        message.requestId,
        message.allowed,
        message.rule,
        message.updatedInput,
        message.denyMessage,
        message.permissionUpdates,
        false,
        contentBlocks,
        message.requestInstanceId,
      )
    : conversationService.respondToPermission(
        sessionId,
        message.requestId,
        message.allowed,
        message.rule,
        message.updatedInput,
        message.denyMessage,
        message.permissionUpdates,
      )
  if (resolved) {
    // Both the SDK write and turn observers can synchronously replace the prompt.
    if (conversationService.hasPendingPermissionRequest(sessionId, message.requestId)) return false
    emitSessionTurnEvent({
      type: 'output', sessionId,
      message: {
        type: 'control_response', request_id: message.requestId,
        ...(message.requestInstanceId && { request_instance_id: message.requestInstanceId }),
      },
    })
    if (conversationService.hasPendingPermissionRequest(sessionId, message.requestId)) return false
    sendToSession(sessionId, {
      type: 'permission_resolved',
      requestId: message.requestId,
      requestInstanceId: message.requestInstanceId,
      permissionType: 'tool',
      allowed: message.allowed,
    })
  } else if (isPendingApproval(sessionId, target)) {
    const input = target.toolName === 'AskUserQuestion' && contentBlocks
      ? pendingPermissionRequest(sessionId, message.requestId)?.input : undefined
    const attemptId = contentBlocks && recordRejectedAttachment(sessionId, message, input)
    sendApprovalError(ws, {
      type: 'error', code: 'PERMISSION_RESPONSE_DROPPED', permissionType: 'tool',
      message: 'The approval was not delivered. Reconnect and submit your decision again.',
      requestId: message.requestId, requestInstanceId: message.requestInstanceId, approvalOutcome: 'rejected',
      inputAttemptId: message.inputAttemptId,
      ...(attemptId && { attachmentAttemptId: attemptId }),
    })
  }
  console.log(`[WS] Permission response for ${message.requestId}: ${message.allowed}`)
  return resolved
}

export function runtimeRequestId(turnId: string, requestId: string) {
  return 'runtime:' + turnId + ':' + requestId
}

export function runtimePermissionMessage(event: RuntimeEvent, turnId: string): ServerMessage | undefined {
  if (event.kind === 'approval.requested' && event.request.kind === 'user-input' && event.request.form) {
    return {
      type: 'permission_request', requestId: runtimeRequestId(turnId, event.request.requestId),
      toolUseId: event.request.toolUseId, toolName: 'AskUserQuestion',
      description: event.request.title, input: { questions: event.request.form.questions },
    }
  }
  if (event.kind === 'approval.requested' && event.request.kind === 'tool') {
    const { request } = event
    const always = request.options.filter(option => option.effect === 'allow-always')
    return {
      type: 'permission_request', requestId: runtimeRequestId(turnId, request.requestId),
      ...(request.toolUseId && { toolUseId: request.toolUseId }),
      ...(request.parentToolUseId && { parentToolUseId: request.parentToolUseId }),
      toolName: request.tool?.name ?? 'RuntimeTool', description: request.title,
      input: request.tool?.input ?? { title: request.title },
      allowAlwaysLabel: always.length === 1 ? always[0]!.label || null : null,
    }
  }
  if (event.kind === 'approval.resolved') {
    return {
      type: 'permission_resolved', requestId: runtimeRequestId(turnId, event.requestId), permissionType: 'tool',
      allowed: event.decision.effect?.startsWith('allow-') ?? false,
    }
  }
}

async function respondRuntimePermission(ws: SessionConnection, message: Extract<ClientMessage, { type: 'permission_response' }>) {
  const { runtimeHost, sessionId } = ws.data
  const pending = runtimeHost?.pendingApprovals(sessionId).find(({ event, turnId }) =>
    runtimeRequestId(turnId, event.request.requestId) === message.requestId)
  const reject = (approvalOutcome: 'rejected' | 'uncertain') => sendMessage(ws, {
    type: 'error', code: 'RUNTIME_APPROVAL_SYNC_REQUIRED', requestId: message.requestId, permissionType: 'tool',
    inputAttemptId: message.inputAttemptId,
    message: 'Synchronize the session to check the approval outcome.', approvalOutcome,
  })
  if (!pending || !runtimeHost) return reject('uncertain')
  const { event, turnId } = pending
  const form = event.request.kind === 'user-input' ? event.request.form : undefined
  const always = message.rule === 'always' && message.allowed && !form
  if (message.rule !== undefined && !always) return reject('rejected')
  const effect = always ? 'allow-always' : message.allowed ? 'allow-once' : 'deny'
  const matches = event.request.options.filter(item => item.effect === effect)
  const option = matches.length === 1 ? matches[0] : undefined
  if (!option || (always && !option.label) || (!form && event.request.kind !== 'tool') || typeof message.allowed !== 'boolean' ||
      message.permissionUpdates?.length || message.runtimeOverride || (message.updatedInput && (!form || !message.allowed))) return reject('rejected')
  const answer = message.allowed ? form?.readAnswers(message.updatedInput?.answers) : undefined
  if (form && message.allowed && !answer) return reject('rejected')
  const publish = form && ws.data.localTools?.questionImages(sessionId)
  let images
  if (message.attachments !== undefined && !Array.isArray(message.attachments)) return reject('rejected')
  if (message.attachments?.length) {
    if (!form || !answer || !publish || !ws.data.localRuntimeControl) return reject('rejected')
    try {
      images = await prepareQuestionImages(form.questions, message.updatedInput?.questionImageIndices, message.attachments)
    } catch {
      return reject('rejected')
    }
    if (!runtimeHost.pendingApprovals(sessionId).some(item => item.event === event && item.turnId === turnId)) {
      return reject('uncertain')
    }
  }
  try {
    await runtimeHost.respondApproval(sessionId, event.request.requestId, option.id, { runId: event.runId, turnId }, answer)
    publish?.(images)
  } catch {
    reject('uncertain')
  }
}

async function handlePermissionResponse(
  ws: SessionConnection,
  message: Extract<ClientMessage, { type: 'permission_response' }>
) {
  const { sessionId } = ws.data
  if (typeof message.requestId === 'string' && /^runtime:[a-f0-9-]{36}:/.test(message.requestId)) {
    if (message.requestInstanceId !== undefined) return
    return respondRuntimePermission(ws, message)
  }
  const toolName = pendingPermissionTool(sessionId, message)
  if (!toolName || conversationService.isPermissionResponsePending(sessionId, message.requestId)) return
  if (toolName === EXIT_PLAN_MODE_TOOL_NAME && message.inputAttemptId) {
    const request = pendingPermissionRequest(sessionId, message.requestId)
    // A delayed copy of a refused decision cannot join or replace a fresh retry.
    if (request && rejectedPlanAttemptIds(sessionId, request)?.includes(message.inputAttemptId)) {
      return syncPermissionRequests(ws)
    }
  }
  const earlier = currentApprovalTransition(sessionId, message.requestId)
  if (earlier) {
    if ('controller' in earlier && message.inputAttemptId) earlier.otherAttempts?.set(ws, message.inputAttemptId)
    return
  }
  const target: ApprovalTarget = {
    requestId: message.requestId,
    requestInstanceId: message.requestInstanceId,
    toolName,
    legacyInput: message.requestInstanceId === undefined
      ? pendingPermissionRequest(sessionId, message.requestId)?.input : undefined,
  }
  if (message.allowed && message.runtimeOverride && toolName === EXIT_PLAN_MODE_TOOL_NAME) {
    const transitions = approvalTransitions.get(sessionId) ?? new Map<string, ApprovalTransition>()
    const submission: PlanApproval = {
      ...target, started: false, controller: new AbortController(), turn: activeUserTurns.get(sessionId),
      otherAttempts: new Map(),
    }
    transitions.set(message.requestId, submission)
    approvalTransitions.set(sessionId, transitions)
    return enqueueRuntimeTransition(sessionId, () => handlePlanApprovalWithRuntimeOverride(ws, message, submission)).catch((err) => {
      if (approvalTransitions.get(sessionId)?.get(message.requestId) !== submission) return
      const current = isPendingApproval(sessionId, submission)
      if ((submission.requestInstanceId !== undefined || submission.legacyInput) && !current) return
      console.error(`[WS] Plan approval with runtime override failed for ${sessionId}:`, err)
      const pending = !submission.started && current
      sendApprovalError(ws, {
        type: 'error',
        message: pending
          ? 'Failed to apply the execution model. The plan is still waiting for approval.'
          : 'Failed to complete the execution model transition. Synchronize the session before continuing.',
        code: 'RUNTIME_CONFIG_INVALID',
        requestId: message.requestId,
        requestInstanceId: message.requestInstanceId,
        inputAttemptId: message.inputAttemptId,
        permissionType: 'tool',
        approvalOutcome: pending ? 'rejected' : 'uncertain',
      })
    }).finally(() => {
      submission.otherAttempts = undefined
      if (transitions.get(message.requestId) !== submission) return
      if (!submission.started || !isPendingApproval(sessionId, submission)) {
        transitions.delete(message.requestId)
        if (transitions.size === 0 && approvalTransitions.get(sessionId) === transitions) approvalTransitions.delete(sessionId)
      }
    })
  }
  let contentBlocks
  if (Array.isArray(message.attachments) && message.attachments.length > 0) {
    const input = toolName === 'AskUserQuestion' ? pendingPermissionRequest(sessionId, message.requestId)?.input : undefined
    const superseded = () => isPermissionSubmitting(sessionId, message.requestId) || !isPendingApproval(sessionId, target)
    try {
      conversationService.cancelAutoQuestionAnswer(sessionId, message.requestId, message.requestInstanceId)
      if (superseded()) return
      contentBlocks = await conversationService.materializePermissionAttachments(sessionId, message.attachments)
    } catch (err) {
      // Another window may have answered while the images were being prepared.
      if (superseded()) return
      const attemptId = recordRejectedAttachment(sessionId, message, input)
      console.error(`[WS] Failed to process permission response attachments for ${sessionId}:`, err)
      sendApprovalError(ws, {
        type: 'error', code: 'ATTACHMENT_PROCESSING_FAILED',
        ...(attemptId && { attachmentAttemptId: attemptId }),
        message: 'Failed to process attached images. The question is still waiting for your answer.',
        requestInstanceId: message.requestInstanceId,
        inputAttemptId: message.inputAttemptId,
        requestId: message.requestId, permissionType: 'tool', approvalOutcome: 'rejected',
      })
      return
    }
    if (superseded()) return
  }
  try {
    finalizePermissionResponse(ws, message, target, contentBlocks)
  } catch (err) {
    if ((target.requestInstanceId !== undefined || target.legacyInput) && !isPendingApproval(sessionId, target)) return
    // The SDK owner's claim survives reconnects. A session-wide lock would
    // also block the same request ID on a replacement process.
    if (!conversationService.isPermissionResponsePending(sessionId, message.requestId)) {
      const locked = approvalTransitions.get(sessionId) ?? new Map<string, ApprovalTransition>()
      locked.set(message.requestId, { ...target, uncertain: true })
      approvalTransitions.set(sessionId, locked)
    }
    console.error(`[WS] Permission response outcome uncertain for ${sessionId}:`, err)
    sendApprovalError(ws, {
      type: 'error', code: 'PERMISSION_RESPONSE_UNCERTAIN',
      message: 'Permission response outcome is uncertain. Synchronize the session before continuing.',
      requestInstanceId: message.requestInstanceId,
      inputAttemptId: message.inputAttemptId,
      requestId: message.requestId, permissionType: 'tool', approvalOutcome: 'uncertain',
    })
  }
}

function extractSessionModeUpdate(
  permissionUpdates: unknown[] | undefined,
): PermissionMode | undefined {
  if (!Array.isArray(permissionUpdates)) return undefined
  for (const update of permissionUpdates) {
    if (!update || typeof update !== 'object') continue
    const candidate = update as { type?: unknown; destination?: unknown; mode?: unknown }
    if (
      candidate.type === 'setMode' &&
      candidate.destination === 'session' &&
      isPermissionMode(candidate.mode)
    ) {
      return candidate.mode
    }
  }
  return undefined
}

function observePlanInterruption(sessionId: string, signal: AbortSignal) {
  const { promise, resolve } = Promise.withResolvers<boolean>()
  let interrupted = false
  const callback = (msg: {
    type?: string; parent_tool_use_id?: string; isReplay?: boolean; message?: { content?: unknown }
    subtype?: string; is_error?: boolean; result?: string; stop_reason?: string
  }) => {
    if (!msg || msg.parent_tool_use_id) return
    // QueryEngine reports a synthetic user interruption as an empty success.
    // A successful result alone can instead mean the old model finished the plan.
    if (msg.type === 'user' && !msg.isReplay) {
      const content = msg.message?.content
      const block = Array.isArray(content) && content.length === 1 ? content[0] : undefined
      interrupted = block?.type === 'text' &&
        (block.text === INTERRUPT_MESSAGE || block.text === INTERRUPT_MESSAGE_FOR_TOOL_USE)
    }
    if (msg.type === 'result') {
      resolve(interrupted && msg.subtype === 'success' && msg.is_error === false &&
        msg.result === '' && msg.stop_reason !== 'end_turn')
    }
  }
  const cancel = () => resolve(false)
  const timeout = setTimeout(cancel, 10_000)
  conversationService.onOutput(sessionId, callback)
  signal.addEventListener('abort', cancel, { once: true })
  return {
    promise,
    dispose() {
      clearTimeout(timeout)
      signal.removeEventListener('abort', cancel)
      conversationService.removeOutputCallback(sessionId, callback)
    },
  }
}

function rejectStartedSideChatProviderChange(
  ws: SessionConnection,
  requestedProviderId: string | null,
  decision?: Extract<ClientMessage, { type: 'permission_response' }>,
  request?: RuntimeRequest,
): boolean {
  const { sessionId } = ws.data
  const side = getSideChat(sessionId)
  if (!side?.started) return false
  const providerId = runtimeOverrides.get(sessionId)?.providerId ?? side.launchInfo.runtimeProviderId ?? null
  if (providerId === requestedProviderId) return false
  sendApprovalError(ws, {
    type: 'error',
    code: 'SIDE_CHAT_RUNTIME_RESTART_UNAVAILABLE',
    message: 'Open a new side chat to change provider or reasoning effort.',
    ...(request && { runtimeRequestId: request.id }),
    ...(decision && {
      requestId: decision.requestId, requestInstanceId: decision.requestInstanceId, inputAttemptId: decision.inputAttemptId,
      permissionType: 'tool' as const, approvalOutcome: 'rejected' as const,
    }),
  })
  return true
}

async function handlePlanApprovalWithRuntimeOverride(
  ws: SessionConnection,
  message: Extract<ClientMessage, { type: 'permission_response' }>,
  submission: PlanApproval,
): Promise<void> {
  const { sessionId } = ws.data
  const { signal } = submission.controller
  const ownsApproval = () => approvalTransitions.get(sessionId)?.get(message.requestId) === submission
  const cancelled = () => signal.aborted || migrationMaintenance.isActive
  const canApprove = () => !cancelled() && ownsApproval() && isPendingApproval(sessionId, submission)
  const submitApproval = () => {
    if (!canApprove()) return false
    // Keep the transition locked if a write throws, unlock on a known refusal.
    submission.started = true
    submission.started = finalizePermissionResponse(ws, message, submission)
    return submission.started
  }
  if (!canApprove()) return
  if (rejectStartedSideChatProviderChange(ws, message.runtimeOverride!.providerId, message)) return
  const launchInfo = await sessionService.getSessionLaunchInfo(sessionId)
  if (!canApprove()) return
  const normalized = await normalizeRuntimeOverrideInput(message.runtimeOverride!, { sessionId, launchInfo, strict: true })
  if (!canApprove()) return
  const rejectSelection = (reason: RuntimeConfigFailure) => {
    sendApprovalError(ws, {
      type: 'error',
      message: runtimeConfigError(reason),
      code: 'RUNTIME_CONFIG_INVALID',
      requestId: message.requestId,
      requestInstanceId: message.requestInstanceId,
      inputAttemptId: message.inputAttemptId,
      permissionType: 'tool',
      approvalOutcome: 'rejected',
    })
  }
  if (normalized.ok === false) return rejectSelection(normalized.reason)
  let nextOverride: RuntimeOverride = { ...normalized.override, approvedPlan: true }
  const prevOverride = runtimeOverrides.get(sessionId)
  // Older ExitPlanMode clients only supply a model. Preserve the existing
  // process-scoped OAuth tier when the approval does not explicitly change it.
  if (isOpenAIOfficialProviderId(nextOverride.providerId) && message.runtimeOverride!.openAIFastMode === undefined) {
    nextOverride = { ...nextOverride, openAIFastMode: prevOverride?.openAIFastMode ?? launchInfo?.openAIFastMode ?? false }
  }
  const currentProviderId = prevOverride ? prevOverride.providerId : launchInfo?.runtimeProviderId ?? null
  if (currentProviderId === null && nextOverride.providerId === null) {
    const previous = prevOverride ?? launchInfo
    if (nextOverride.claudeFastMode === undefined && supportsClaudeFast(nextOverride.modelId)) {
      nextOverride.claudeFastMode = previous?.claudeFastMode
    }
    if (nextOverride.ultracode === undefined && supportsClaudeXHigh(nextOverride.modelId)) {
      nextOverride.ultracode = previous?.ultracode
    }
  }
  const currentModelId = prevOverride?.modelId ?? launchInfo?.runtimeModelId ?? undefined
  const currentEffort = prevOverride?.effort ?? launchInfo?.effortLevel ?? undefined
  // A next-turn selection has already updated the saved settings, but the
  // process waiting on ExitPlanMode is still using its previous environment.
  const pendingRestart = deferredRuntimeRestarts.has(sessionId) || deferredCliRuntimeRestarts.has(sessionId)
  if (activeUserTurns.get(sessionId) !== submission.turn) {
    throw new Error('The turn changed before the plan could be approved')
  }

  if (
    !pendingRestart &&
    currentProviderId === nextOverride.providerId &&
    currentModelId === nextOverride.modelId &&
    currentEffort === nextOverride.effort &&
    sameRuntimeModes(prevOverride ?? launchInfo, nextOverride)
  ) {
    if (nextOverride.preserveProvider && !matchesRuntime(nextOverride, conversationService.getSessionRuntimeSelection(sessionId))) {
      return rejectSelection('provider')
    }
    rejectedRuntimeConfigs.delete(sessionId)
    submitApproval()
    return
  }

  if (isSideChatId(sessionId) && (currentProviderId !== nextOverride.providerId || (nextOverride.effort !== undefined && nextOverride.effort !== currentEffort) || !sameRuntimeModes(prevOverride ?? launchInfo, nextOverride))) {
    sendApprovalError(ws, {
      type: 'error', code: 'SIDE_CHAT_RUNTIME_RESTART_UNAVAILABLE',
      message: 'Open a new side chat to change provider or reasoning effort.',
      requestId: message.requestId, requestInstanceId: message.requestInstanceId,
      inputAttemptId: message.inputAttemptId,
      permissionType: 'tool', approvalOutcome: 'rejected',
    })
    return
  }

  const canSwitchInProcess =
    !pendingRestart &&
    conversationService.hasSession(sessionId) &&
    currentProviderId === nextOverride.providerId &&
    (nextOverride.effort === undefined || nextOverride.effort === currentEffort) &&
    sameRuntimeModes(prevOverride ?? launchInfo, nextOverride)

  if (canSwitchInProcess) {
    // Keep the permission pending until the CLI acknowledges set_model. Only
    // a confirmed refusal before delivery permits another decision.
    submission.started = true
    try {
      if (!await conversationService.setModel(sessionId, nextOverride.modelId, undefined, signal)) {
        throw new Error('Execution model owner is no longer available')
      }
    } catch (error) {
      if (error instanceof ControlRequestNotSentError) submission.started = false
      throw error
    }
    if (!canApprove()) return
    const appliedOverride = nextOverride.effort === undefined && currentEffort
      ? { ...nextOverride, effort: currentEffort, requestedConfig: {
          providerId: nextOverride.providerId, modelId: message.runtimeOverride!.modelId,
          ...readRuntimeModes(message.runtimeOverride!),
        } }
      : nextOverride
    rejectedRuntimeConfigs.delete(sessionId)
    runtimeOverrides.set(sessionId, appliedOverride)
    runtimeOverrideVersions.set(sessionId, (runtimeOverrideVersions.get(sessionId) ?? 0) + 1)
    await persistSessionRuntimeConfig(sessionId, appliedOverride)
    if (!await broadcastAppliedRuntimeConfig(sessionId, { requireLive: true, rejectApproval: () => rejectSelection('provider') })) {
      // set_model completed, but the approval was never sent.
      submission.started = false
      return
    }
    submitApproval()
    return
  }

  // A restart would stop the scheduled occurrence and run its continuation
  // outside the scheduler's timeout and result tracking.
  if (submission.turn?.scheduledTask) {
    sendApprovalError(ws, {
      type: 'error', code: 'SCHEDULED_TASK_RUNTIME_RESTART_UNAVAILABLE',
      message: 'Approve the scheduled plan with the current runtime, or stop the task before changing providers.',
      requestId: message.requestId, requestInstanceId: message.requestInstanceId,
      inputAttemptId: message.inputAttemptId,
      permissionType: 'tool', approvalOutcome: 'rejected',
    })
    return
  }

  // Cross-provider (or effort change): provider env is fixed at process spawn,
  // so this automates the manual "approve → stop → switch model → continue"
  // flow. The interrupted turn may bill one partial request to the planning
  // model — same as the manual flow.
  let approvedMode: PermissionMode | undefined
  // A delivered plan leaves the pending set. A new holder can appear before
  // interruption or while its result is being observed.
  const canContinue = () => ownsApproval() &&
    (!conversationService.hasPendingPermissionRequest(sessionId, message.requestId) || isPendingApproval(sessionId, submission))
  // A local owner can finish synchronously while receiving the decision or interrupt.
  const result = observePlanInterruption(sessionId, signal)
  const liveOwner = ownerBeforeRestart(sessionId, prevOverride, launchInfo)
  let interrupted = false
  try {
    if (!submitApproval() || !canContinue()) return
    approvedMode = extractSessionModeUpdate(message.permissionUpdates)
    deferredRuntimeRestarts.delete(sessionId)
    deferredCliRuntimeRestarts.delete(sessionId)
    if (handleStopGeneration(ws, { planApproval: submission })) interrupted = await result.promise
  } finally {
    result.dispose()
    // Preserve the selected model on an ambiguous write, but only persist a
    // permission change on confirmed acceptance. A refusal commits neither.
    if (submission.started && canContinue()) await persistSessionRuntimeConfig(sessionId, nextOverride, approvedMode)
  }
  if (!canContinue()) return
  rejectedRuntimeConfigs.delete(sessionId)
  runtimeOverrides.set(sessionId, nextOverride)
  runtimeOverrideVersions.set(sessionId, (runtimeOverrideVersions.get(sessionId) ?? 0) + 1)
  if (interrupted && !cancelled()) {
    const restarted = await restartSessionWithRuntimeConfig(ws, sessionId, { signal })
    if (!canContinue() || (!restarted && !cancelled())) return
  }
  if (!interrupted || cancelled()) {
    // The approval was delivered. Keep the requested model for the next
    // explicit input, without starting work behind Stop.
    deferredRuntimeRestarts.set(sessionId, { runtime: nextOverride, liveOwner, waitForInput: true })
    if (!cancelled()) sendToSession(sessionId, {
      type: 'error', code: 'CLI_RESTART_FAILED',
      message: 'The plan was approved, but interruption was not confirmed. Check the session before continuing.',
    })
    return
  }
  if (submission.waitingInput || activeUserTurns.has(sessionId)) return

  const clients = activeSessions.get(sessionId)
  const resumeWs = clients && clients.has(ws) ? ws : clients?.values().next().value
  if (!resumeWs) return
  const resumeTurn: ActiveUserTurnState = { messageSent: false, planExecution: true }
  void migrationMaintenance.track(handleUserMessage(
    resumeWs,
    { type: 'user_message', content: PLAN_EXECUTION_CONTINUE_MESSAGE },
    resumeTurn,
  )).catch((err) => {
    console.error(`[WS] Failed to auto-continue plan execution for ${sessionId}:`, err)
  })
}

function handleComputerUsePermissionResponse(
  ws: SessionConnection,
  message: Extract<ClientMessage, { type: 'computer_use_permission_response' }>
) {
  const { sessionId } = ws.data
  if (!computerUseApprovalService.getPendingRequests(sessionId).some(request => request.requestId === message.requestId)) return
  const ok = computerUseApprovalService.resolveApproval(
    message.requestId,
    message.response,
  )
  if (!ok) {
    console.warn(
      `[WS] Ignored Computer Use permission response for unknown request ${message.requestId} from ${sessionId}`
    )
    return
  }
  sendToSession(sessionId, {
    type: 'permission_resolved',
    requestId: message.requestId,
    permissionType: 'computer_use',
    allowed: message.response.userConsented !== false,
  })
  emitSessionTurnEvent({ type: 'output', sessionId, message: { type: 'control_response', request_id: message.requestId } })
}

async function handleSetPermissionMode(
  ws: SessionConnection,
  message: Extract<ClientMessage, { type: 'set_permission_mode' }>
): Promise<void> {
  const { sessionId } = ws.data
  if (!isPermissionMode(message.mode)) {
    sendMessage(ws, {
      type: 'error',
      message: 'Permission mode is invalid.',
      code: 'PERMISSION_MODE_INVALID',
    })
    return
  }
  // Cold sessions must participate in the same transition queue: a following
  // turn or prewarm must not start with stale metadata while this write waits.
  await enqueueRuntimeTransition(sessionId, async () => {
    const launch = !conversationService.hasSession(sessionId) || message.mode === 'plan'
      ? await sessionService.getSessionLaunchInfo(sessionId) : null
    if (launch?.executionBinding?.driverId === 'dsh-native') {
      sendError(ws, 'This runtime does not support permission changes.', 'PERMISSION_MODE_INVALID')
      return
    }
    if (message.mode === 'plan' && launch?.agentProfile === 'lean') {
      sendMessage(ws, { type: 'error', message: 'Plan mode is unavailable in lean sessions. Choose another permission mode.', code: 'LEAN_CAPABILITY_UNAVAILABLE' })
      return
    }
    const pendingStartup = sessionStartupPromises.get(sessionId)
    if (pendingStartup) {
      await pendingStartup.catch(() => undefined)
      if (!conversationService.hasSession(sessionId)) return
    }

    const host = ws.data.runtimeHost
    if (host?.hasSession(sessionId)) {
      const owner = host.getSession(sessionId)
      if (!ws.data.localRuntimeControl || !owner.snapshot?.configuration?.permissionModes.some(mode => mode === message.mode)) {
        sendMessage(ws, activeAntigravity(owner, 'failed'))
        return
      }
      await applyAntigravityConfiguration(host, sessionId, owner, { key: 'permissionMode', value: message.mode })
      return
    }
    if (!conversationService.hasSession(sessionId)) {
      if (launch?.executionBinding?.driverId === 'antigravity-acp') {
        sendMessage(ws, { type: 'antigravity_session', state: 'resume', configStatus: 'failed' })
        return
      }
      if (await persistSessionPermissionMode(sessionId, message.mode)) {
        sendMessage(ws, { type: 'permission_mode_changed', mode: message.mode })
      }
      return
    }

    await applyPermissionModeToActiveSession(ws, sessionId, message.mode)
  })
}

const BYPASS_CAPABILITY_UNAVAILABLE =
  'Cannot set permission mode to bypassPermissions because the session was not launched with --dangerously-skip-permissions'

export function shouldFallbackToPermissionRestart(
  mode: PermissionMode,
  error: unknown,
): boolean {
  if (mode !== 'bypassPermissions') return false
  const message = error instanceof Error ? error.message : String(error)
  return message.includes(BYPASS_CAPABILITY_UNAVAILABLE)
}

async function applyPermissionModeToActiveSession(
  ws: SessionConnection,
  sessionId: string,
  mode: PermissionMode,
): Promise<void> {
  // The latest choice wins over a restart still waiting for the turn to end.
  deferredPermissionModes.delete(sessionId)
  const currentMode = conversationService.getSessionPermissionMode(sessionId)
  if (currentMode === mode) {
    sessionService.claimPlaceholder(sessionId)
    sendToSession(sessionId, { type: 'permission_mode_changed', mode })
    return
  }
  // The CLI applies set_permission_mode in-process, mid-turn included: tool
  // calls after the switch are checked under the new mode, while a request the
  // user is already looking at stays pending until they answer it.
  try {
    const ok = await conversationService.setPermissionMode(sessionId, mode)
    if (!ok) {
      console.warn(`[WS] Ignored permission mode update for inactive session ${sessionId}`)
      return
    }
    await commitConfirmedPermissionMode(sessionId, mode)
  } catch (err) {
    if (!isSideChatId(sessionId) && shouldFallbackToPermissionRestart(mode, err)) {
      // Only the legacy restart would end the running turn; let it finish first.
      if (shouldDeferRuntimeRestartForActiveTurn(sessionId)) {
        deferredPermissionModes.set(sessionId, mode)
        return
      }
      await restartSessionWithPermissionMode(ws, sessionId, mode)
      return
    }
    const errMsg = err instanceof Error ? err.message : String(err)
    console.warn(`[WS] Failed to set permission mode for ${sessionId}: ${errMsg}`)
    sendMessage(ws, {
      type: 'error',
      message: `Failed to set permission mode: ${errMsg}`,
      code: 'PERMISSION_MODE_CHANGE_FAILED',
    })
  }
}

const RUNTIME_PROVIDER_UNAVAILABLE = 'The selected provider or model is unavailable. Select a provider and model again.'
type RuntimeConfigFailure = 'provider' | 'model' | 'effort' | 'fast' | 'ultracode'

function rejectRuntimeProvider(ws: SessionConnection, runtimeRequestId?: string) {
  rejectedRuntimeConfigs.set(ws.data.sessionId, RUNTIME_PROVIDER_UNAVAILABLE)
  sendError(ws, RUNTIME_PROVIDER_UNAVAILABLE, 'RUNTIME_CONFIG_INVALID', runtimeRequestId)
}

function sendRuntimeTransitionError(recipient: SessionConnection, message: string, code: string, request?: RuntimeRequest) {
  // A deferred CLI change and a provider choice can originate on different sockets.
  if (request && request.registration !== request.requester.data.clientRegistration) {
    if (request.requester === recipient) return
    request = undefined
  }
  if (request && request.requester !== recipient) sendError(request.requester, message, code, request.id)
  sendError(recipient, message, code, request?.requester === recipient ? request.id : undefined)
}

function unavailableRuntimeProvider() {
  return new ApiError(409, RUNTIME_PROVIDER_UNAVAILABLE, 'RUNTIME_CONFIG_INVALID')
}

function runtimeConfigError(reason: RuntimeConfigFailure): string {
  switch (reason) {
    case 'provider': return RUNTIME_PROVIDER_UNAVAILABLE
    case 'model': return 'Runtime model selection is invalid.'
    case 'effort': return 'Runtime effort selection is invalid.'
    case 'fast': return 'Claude Fast requires Opus 4.8 or 4.6 on Claude Official.'
    case 'ultracode': return 'Ultracode requires an xhigh-capable Claude model.'
  }
}

async function normalizeRuntimeOverrideInput(
  input: RuntimeConfig & { preserveProvider?: boolean; editRevision?: string },
  source: {
    sessionId: string
    launchInfo: SessionLaunchInfo | null
    strict?: boolean
    confirmedLive?: boolean
    reselect?: AccountRevisionConflict
  },
): Promise<
  | { ok: true; override: RuntimeOverride }
  | { ok: false; reason: RuntimeConfigFailure; conflict?: AccountRevisionConflict }
> {
  let modelId = typeof input.modelId === 'string' ? input.modelId.trim() : ''
  if (input.providerId != null && typeof input.providerId !== 'string') return { ok: false, reason: 'provider' }
  if (input.editRevision !== undefined && (input.preserveProvider !== true || typeof input.editRevision !== 'string')) {
    return { ok: false, reason: 'provider' }
  }
  if (input.preserveProvider === true && (!modelId || typeof input.providerId !== 'string' || !input.providerId.trim())) {
    return { ok: false, reason: 'provider' }
  }
  if (!modelId) return { ok: false, reason: 'model' }
  if (input.claudeFastMode === true && (input.providerId !== null || !supportsClaudeFast(modelId))) {
    return { ok: false, reason: 'fast' }
  }
  if (input.ultracode === true && (input.providerId !== null || !supportsClaudeXHigh(modelId))) {
    return { ok: false, reason: 'ultracode' }
  }
  const requestedEffort =
    typeof input.effortLevel === 'string' ? input.effortLevel.trim() : undefined
  const previous = runtimeOverrides.get(source.sessionId)
  const saved = savedRuntimeSelection(source.launchInfo)
  let selection: RuntimeOverride = {
    providerId: input.providerId ?? null, modelId,
    ...((saved?.preserveProvider || previous?.preserveProvider) && { preserveProvider: false }),
  }
  if (typeof input.providerId === 'string') {
    const prior = previous?.providerId === input.providerId ? previous : undefined
    const persisted = saved?.providerId === input.providerId ? saved : undefined
    if (input.preserveProvider === true || prior?.preserveProvider || persisted?.preserveProvider) {
      selection.preserveProvider = true
    }
    if (prior?.providerBinding || persisted?.requireAccount) selection.requireAccount = true
    const stored = await readRuntimeProvider(selection)
    const resolved = await currentRuntimeProvider(stored)
    if (typeof resolved === 'string') {
      if (source.strict) return { ok: false, reason: 'model' }
      if (resolved === 'invalid' || selection.preserveProvider) return { ok: false, reason: 'provider' }
      // Reopened tabs can still hold a provider deleted in Settings. Resolve
      // the complete replacement before validating effort or acknowledging it:
      // an effort attached to the deleted provider cannot apply to the new one.
      if (requestedEffort !== undefined && !isModelReasoningEffort(requestedEffort)) {
        return { ok: false, reason: 'effort' }
      }
      const fallback = await legacyRuntimeFallback(source.sessionId, input.providerId, modelId, source.launchInfo)
      if (!fallback) return { ok: false, reason: 'provider' }
      return {
        ok: true,
        override: {
          ...fallback.override,
          requestedConfig: {
            providerId: input.providerId,
            modelId,
            ...(requestedEffort !== undefined ? { effortLevel: requestedEffort } : {}),
            ...(typeof input.openAIFastMode === 'boolean' ? { openAIFastMode: input.openAIFastMode } : {}),
          },
        },
      }
    }
    // Reject a stale editor while retaining the exact conflict it observed.
    // A fresh request on this socket may then confirm only that replacement.
    const staleEdit = input.editRevision !== undefined &&
      (typeof stored === 'string' || !stored.account || input.editRevision !== providerEditRevision(stored.account))
    const canReplace = !source.strict && !getSideChat(source.sessionId)?.started
    const canRebind = canReplace && !staleEdit && (input.editRevision !== undefined ||
      rejectedRuntimeConfigs.get(source.sessionId) === RUNTIME_PROVIDER_UNAVAILABLE)
    const savedRevision = persisted?.runtimeAccountRevision
    if (savedRevision !== undefined && savedRevision !== resolved.runtimeAccountRevision) {
      // A fresh editor revision authenticates today's catalog, not the account
      // that originally ran this session. A cold restore must stop once.
      const retry = source.reselect
      const reselected = retry?.providerId === input.providerId && retry.saved === savedRevision &&
        retry.replacement === resolved.runtimeAccountRevision
      const liveChange = source.confirmedLive && prior?.runtimeAccountRevision === savedRevision
      if (!canRebind || (!liveChange && !reselected)) {
        const conflict = canReplace && resolved.runtimeAccountRevision
          ? { providerId: input.providerId, saved: savedRevision, replacement: resolved.runtimeAccountRevision }
          : undefined
        return { ok: false, reason: 'provider', conflict }
      }
    }
    if (staleEdit || (!canRebind && prior?.providerBinding && prior.providerBinding !== resolved.providerBinding)) {
      return { ok: false, reason: 'provider' }
    }
    selection = resolved
  }
  if (isGrokOfficialProviderId(input.providerId)) {
    modelId = (await getGrokReasoningEfforts(modelId)).modelId
  }
  const effortResolution = requestedEffort === undefined
    ? { valid: true, effort: undefined }
    : await resolveRuntimeEffort(input.providerId, modelId, requestedEffort)
  if (!effortResolution.valid) return { ok: false, reason: 'effort' }
  return {
    ok: true,
    override: {
      ...selection,
      modelId,
      ...(effortResolution.effort ? { effort: effortResolution.effort } : {}),
      ...(input.providerId === null
        ? readRuntimeModes({ claudeFastMode: input.claudeFastMode, ultracode: input.ultracode }) : {}),
      ...(isOpenAIOfficialProviderId(input.providerId) && typeof input.openAIFastMode === 'boolean'
        ? { openAIFastMode: input.openAIFastMode } : {}),
    },
  }
}

type AntigravityChange = Extract<ClientMessage, { type: 'set_antigravity_config' }>

type AntigravityState = Extract<ServerMessage, { type: 'antigravity_session' }>

const deferredAntigravity = new Map<string, Map<AntigravityChange['key'], string>>()

function activeAntigravity(owner: RuntimeSession, configStatus?: AntigravityState['configStatus']): AntigravityState {
  return {
    type: 'antigravity_session', state: 'active', modelId: owner.modelId, configStatus,
    snapshot: owner.snapshot, image: owner.capabilities.prompt.image.state === 'native',
  }
}

function isCurrentRuntime(host: RuntimeHost, sessionId: string, owner: RuntimeSession) {
  return host.hasSession(sessionId) && host.getSession(sessionId) === owner
}

async function applyAntigravityConfiguration(
  host: RuntimeHost, sessionId: string, owner: RuntimeSession,
  change?: { key: RuntimeConfigKey; value: string },
  options?: { preserveDeferredOnFailure?: boolean },
): Promise<'applied' | 'stale' | 'failed'> {
  const current = () => isCurrentRuntime(host, sessionId, owner)
  if (!current()) return 'stale'
  let confirmed = !change
  try {
    if (change) {
      if (!owner.setConfig) throw new Error('Cannot configure this runtime')
      await owner.setConfig(change.key, change.value)
      confirmed = true
    }
    if (!current()) return 'stale'
    await persistRuntimeConfiguration(sessionService, sessionId, owner, current)
    if (!current()) return 'stale'
    const mode = owner.snapshot?.configuration?.permissionMode
    sendToSession(sessionId, activeAntigravity(owner, change ? 'applied' : deferredAntigravity.has(sessionId) ? 'deferred' : undefined))
    if (mode && (!change || change.key === 'permissionMode')) {
      sendToSession(sessionId, { type: 'permission_mode_changed', mode })
    }
    return 'applied'
  } catch (error) {
    if (!current()) return 'stale'
    if (confirmed || error instanceof RuntimeConfigurationUnknownError) {
      // A timed out RPC can still take effect. Discard the live handle so the
      // next explicit resume negotiates the last durable selection again.
      if (!options?.preserveDeferredOnFailure) deferredAntigravity.delete(sessionId)
      await host.closeSession(sessionId, true).catch(() => {})
      if (!host.hasSession(sessionId)) {
        const info = await sessionService.getSessionLaunchInfo(sessionId).catch(() => null)
        if (!host.hasSession(sessionId)) sendToSession(sessionId, {
          type: 'antigravity_session', state: 'resume', configStatus: 'failed', modelId: info?.executionBinding?.modelId,
        })
      }
      return 'failed'
    }
    sendToSession(sessionId, activeAntigravity(owner, 'failed'))
    const mode = owner.snapshot?.configuration?.permissionMode
    if (change?.key === 'permissionMode' && mode) sendToSession(sessionId, { type: 'permission_mode_changed', mode })
    return 'failed'
  }
}

export function observeRuntimeConfiguration(host: RuntimeHost, sessionId: string) {
  if (!host.hasSession(sessionId)) return
  const owner = host.getSession(sessionId)
  if (!owner.snapshot?.configuration) return
  void migrationMaintenance.track(enqueueRuntimeTransition(sessionId,
    async () => { await applyAntigravityConfiguration(host, sessionId, owner) }))
}

function handleAntigravityConfig(ws: SessionConnection, change: AntigravityChange) {
  const { sessionId, runtimeHost: host, localRuntimeControl } = ws.data
  return enqueueRuntimeTransition(sessionId, async () => {
    if (!host?.hasSession(sessionId) || host.driverOf(sessionId) === 'dsh-native') {
      await syncCliRuntime(ws)
      return
    }
    const owner = host.getSession(sessionId)
    const config = owner.snapshot?.configuration
    const { key, value } = change
    if (!localRuntimeControl || !owner.setConfig || !config || config.revision !== change.revision ||
        (key !== 'model' && key !== 'effort') || !config[key]?.options.some(item => item.value === value)) {
      sendMessage(ws, activeAntigravity(owner, 'failed'))
      return
    }
    if (activeUserTurns.get(sessionId)?.runtimeHost === host || engineOutputs.get(sessionId)?.owner === owner) {
      const pending = deferredAntigravity.get(sessionId) ?? new Map<AntigravityChange['key'], string>()
      if (key === 'model') pending.delete('effort')
      pending.set(key, value)
      deferredAntigravity.set(sessionId, pending)
      sendToSession(sessionId, activeAntigravity(owner, 'deferred'))
      return
    }
    await applyAntigravityConfiguration(host, sessionId, owner, change)
  })
}

function flushAntigravityConfig(host: RuntimeHost, sessionId: string) {
  const changes = deferredAntigravity.get(sessionId)
  if (!changes) return
  void migrationMaintenance.track(enqueueRuntimeTransition(sessionId, async () => {
    while (deferredAntigravity.get(sessionId) === changes) {
      if (activeUserTurns.has(sessionId) || !host.hasSession(sessionId)) return
      const owner = host.getSession(sessionId)
      let ownerChanged = false
      for (const [key, value] of [...changes]) {
        if (deferredAntigravity.get(sessionId) !== changes || activeUserTurns.has(sessionId)) return
        if (changes.get(key) !== value) continue
        const result = await applyAntigravityConfiguration(host, sessionId, owner, { key, value }, {
          preserveDeferredOnFailure: true,
        })
        if (result === 'stale') {
          ownerChanged = true
          break
        }
        if (result === 'failed') return
        if (changes.get(key) === value) changes.delete(key)
      }
      if (ownerChanged) continue
      if (!changes.size && deferredAntigravity.get(sessionId) === changes) {
        deferredAntigravity.delete(sessionId)
        return
      }
    }
  }))
}

async function prepareBoundWorkspace(
  sessionId: string, info: SessionLaunchInfo, repository?: { branch?: string; worktree: boolean },
) {
  const startup = sessionStartupPromises.get(sessionId)
  if (startup) await startup.catch(() => {})
  if (conversationService.hasSession(sessionId)) {
    if (!prewarmedSessions.has(sessionId) && !prewarmPendingSessions.has(sessionId)) throw ApiError.conflict('CLI already started')
    await conversationService.stopSessionAndWait(sessionId, undefined, { requireExit: true })
    clearPrewarmState(sessionId)
  }
  if (info.executionBinding) {
    await verifyRuntimeWorkspace(sessionId, info)
  } else if (info.repository || repository !== undefined) {
    const workspace = await prepareRuntimeWorkspace(sessionId, info, repository)
    await sessionService.appendSessionMetadata(sessionId, workspace, info)
    return workspace.workDir
  }
  return info.workDir
}

async function openNativeAgent(ws: SessionConnection, request: Extract<ClientMessage, { type: 'open_native_agent' }>) {
  const { sessionId, runtimeHost: host, localRuntimeControl, nativeAgentNode } = ws.data
  if (!localRuntimeControl || !nativeAgentNode || !host || isSideChatId(sessionId)) {
    sendError(ws, `Select ${NATIVE_AGENT_NAME} on the desktop host.`, 'SESSION_ENGINE_UNAVAILABLE')
    return
  }
  const busy = activeUserTurns.has(sessionId)
  await enqueueRuntimeTransition(sessionId, async () => {
    let reason: Extract<ServerMessage, { type: 'native_agent_session' }>['reason'] = 'unavailable'
    let unbound = false
    try {
      const executable = await nativeAgentNode()
      if (!executable) throw ApiError.conflict('Native worker unavailable')
      reason = 'binding'
      const info = await sessionService.getSessionLaunchInfo(sessionId)
      const binding = info?.executionBinding
      unbound = Boolean(info && !binding && !info.cliRuntimeId && !info.transcriptMessageCount)
      if (!info || busy || (!unbound && binding?.driverId !== 'dsh-native') ||
          (binding && (request.repository !== undefined ||
            (request.providerId !== undefined && request.providerId !== binding.providerId) ||
            (request.modelId !== undefined && request.modelId !== binding.modelId)))) {
        throw ApiError.conflict('Session already belongs to another runtime or model')
      }
      reason = 'provider'
      const providerId = binding?.providerId ?? request.providerId
      const modelId = binding?.modelId ?? request.modelId
      if (!isRuntimeIdentifier(providerId) || !isRuntimeIdentifier(modelId)) {
        throw ApiError.badRequest('Select a provider and model')
      }
      const fingerprint = await providerService.nativeModelFingerprint(providerId, modelId)
      if (binding && binding.accountFingerprint !== fingerprint) throw ApiError.conflict('Model authorization changed')
      reason = 'binding'
      let workDir = info.workDir
      let recovered: RuntimeSession['nativeRecovery']
      if (host.hasSession(sessionId)) {
        if (!binding || host.driverOf(sessionId) !== 'dsh-native' ||
            host.getSession(sessionId).nativeSessionId !== binding.nativeSessionId) throw ApiError.conflict('Binding changed')
      } else {
        workDir = await prepareBoundWorkspace(sessionId, info, request.repository)
        reason = 'startup'
        const session = await startNativeAgent(host, executable, sessionId, workDir, { provider: providerId, model: modelId }, info)
        if (session.nativeRecovery && !terminalDelivery(info[nativeHistory]?.last?.state ?? 'unknown')) {
          recovered = session.nativeRecovery
        }
      }
      rejectedCliRuntimeConfigs.delete(sessionId)
      rejectedRuntimeConfigs.delete(sessionId)
      ws.data.nativeSelectionFailed = false
      sendToSession(sessionId, { type: 'native_agent_session', state: 'active', providerId, modelId, workDir })
      if (recovered) sendToSession(sessionId, {
        type: 'native_delivery', messageUuid: recovered.messageUuid, state: recovered.outcome, recovered: true,
      })
    } catch (error) {
      if (error instanceof NativeHistoryMismatchError) reason = 'history'
      // An obsolete window must never redirect its draft to the winning window's model.
      ws.data.nativeSelectionFailed = true
      const failed = { type: 'native_agent_session', state: 'failed', reason, repositoryLaunch: true } as const
      if (unbound && !host.hasSession(sessionId)) {
        rejectedCliRuntimeConfigs.set(sessionId, NATIVE_OPEN_FAILED)
        sendToSession(sessionId, failed)
      } else sendMessage(ws, failed)
    }
  })
}

async function openAntigravitySession(ws: SessionConnection, { modelId, repository }: Extract<ClientMessage, { type: 'open_antigravity' }>) {
  const { sessionId, runtimeHost: host, localRuntimeControl } = ws.data
  const executablePath = antigravityInstallation(host).executablePath
  const failed = () => sendMessage(ws, { type: 'antigravity_session', state: 'failed' })
  if (!localRuntimeControl || !host || !executablePath || !isAbsolute(executablePath) ||
      isSideChatId(sessionId)) return failed()
  await enqueueRuntimeTransition(sessionId, async () => {
    try {
      const info = await sessionService.getSessionLaunchInfo(sessionId)
      const binding = info?.executionBinding
      if (binding?.driverId === 'dsh-native') {
        ws.data.nativeSelectionFailed = true
        return syncCliRuntime(ws)
      }
      // Another window may have committed the binding while this selection was queued.
      if (binding?.driverId === 'antigravity-acp' && host.hasSession(sessionId)) {
        const active = host.getSession(sessionId)
        sendMessage(ws, { type: 'antigravity_session', state: 'active', modelId: active.modelId, workDir: binding.cwd, image: active.capabilities.prompt.image.state === 'native', snapshot: active.snapshot })
        flushAntigravityConfig(host, sessionId)
        return
      }
      if (info?.cliRuntimeId) {
        sendMessage(ws, { type: CLI_RUNTIME_APPLIED_EVENT, cliRuntimeId: info.cliRuntimeId })
        return
      }
      if (activeUserTurns.has(sessionId)) return failed()
      if (!info || (binding && repository !== undefined) || (info.transcriptMessageCount && !binding) ||
          (binding && binding.driverId !== 'antigravity-acp') || (binding && modelId && binding.modelId !== modelId) ||
          (modelId !== undefined && (typeof modelId !== 'string' || !modelId.trim() || modelId.length > 512 || /[\x00-\x1f\x7f]/.test(modelId)))) {
        throw ApiError.conflict('Invalid Antigravity selection')
      }
      let cwd = info.workDir
      const selected = binding?.modelId ?? modelId
      if (!host.hasSession(sessionId)) {
        cwd = await prepareBoundWorkspace(sessionId, info, repository)
        await startAntigravitySession({ host, browsers: ws.data.browserSessions, tools: ws.data.localTools },
          sessionId, cwd, binding, selected, info.permissionMode, info.additionalDirectories)
      }
      rejectedCliRuntimeConfigs.delete(sessionId)
      rejectedRuntimeConfigs.delete(sessionId)
      ws.data.nativeSelectionFailed = false
      const active = host.getSession(sessionId)
      for (const client of activeSessions.get(sessionId) ?? []) {
        sendMessage(client, { ...activeAntigravity(active), ...(client.data.localRuntimeControl && { workDir: cwd }) })
      }
      flushAntigravityConfig(host, sessionId)
    } catch {
      rejectedCliRuntimeConfigs.set(sessionId, ANTIGRAVITY_OPEN_FAILED)
      sendToSession(sessionId, { type: 'antigravity_session', state: 'failed', repositoryLaunch: true })
    }
  })
}

async function handleSetCliRuntime(
  ws: SessionConnection,
  message: Extract<ClientMessage, { type: 'set_cli_runtime' }>,
): Promise<void> {
  const { sessionId } = ws.data
  if (!ws.data.localRuntimeControl) {
    sendMessage(ws, { type: 'error', code: 'CLI_RUNTIME_INVALID', message: 'Select the runtime on the desktop host.' })
    return
  }
  // Register before validation so a following input cannot use the old process.
  const lifetime = holdRuntimeSession(sessionId)
  await enqueueRuntimeTransition(sessionId, async () => {
    if (!lifetime.current()) return
    const cliRuntimeId = message.cliRuntimeId
    try {
      if (cliRuntimeId !== 'bundled' && cliRuntimeId !== 'installed') {
        throw new Error('CLI runtime selection is invalid')
      }
      resolveClaudeCodeRuntimePath(cliRuntimeId)
    } catch {
      cliRuntimeOverrides.delete(sessionId)
      deferredCliRuntimeRestarts.delete(sessionId)
      rejectedCliRuntimeConfigs.set(sessionId, 'The selected CLI runtime is unavailable.')
      sendMessage(ws, { type: 'error', message: 'Unable to select the requested CLI runtime.', code: 'CLI_RUNTIME_INVALID' })
      return
    }
    if (getSideChat(sessionId)?.started) {
      sendMessage(ws, { type: 'error', message: 'Open a new side chat to change CLI runtime.', code: 'SIDE_CHAT_RUNTIME_RESTART_UNAVAILABLE' })
      return
    }

    const launchInfo = await sessionService.getSessionLaunchInfo(sessionId)
    if (!lifetime.current()) return
    const binding = launchInfo?.executionBinding
    if (binding && binding.driverId !== 'legacy-echoflow-runtime') {
      if (binding.driverId === 'dsh-native') {
        ws.data.nativeSelectionFailed = true
        await syncCliRuntime(ws)
        if (!lifetime.current()) return
      }
      sendMessage(ws, {
        type: 'error', code: 'SESSION_ENGINE_UNAVAILABLE',
        message: `This session requires the ${binding.engineId} engine. CLI selection is unavailable.`,
      })
      return
    }

    ws.data.nativeSelectionFailed = false
    const pendingSelection = deferredCliRuntimeRestarts.get(sessionId)
    if (pendingSelection?.runtimeId === cliRuntimeId) {
      pendingSelection.requester = ws
      return
    }
    const currentRuntimeId = conversationService.hasSession(sessionId)
      ? conversationService.getSessionCliRuntimeId(sessionId)
      : launchInfo?.cliRuntimeId
    if (currentRuntimeId === cliRuntimeId && !rejectedCliRuntimeConfigs.has(sessionId)) {
      deferredCliRuntimeRestarts.delete(sessionId)
      await commitCliRuntime(sessionId, cliRuntimeId, lifetime.current)
      if (!lifetime.current()) return
      cliRuntimeOverrides.set(sessionId, cliRuntimeId)
      sendToSession(sessionId, { type: CLI_RUNTIME_APPLIED_EVENT, cliRuntimeId })
      return
    }

    rejectedCliRuntimeConfigs.delete(sessionId)
    cliRuntimeOverrides.set(sessionId, cliRuntimeId)
    runtimeOverrideVersions.set(sessionId, (runtimeOverrideVersions.get(sessionId) ?? 0) + 1)
    if (shouldDeferRuntimeRestartForActiveTurn(sessionId)) {
      deferredCliRuntimeRestarts.set(sessionId, { runtimeId: cliRuntimeId, requester: ws })
      return
    }

    const pendingStartup = sessionStartupPromises.get(sessionId)
    const startupIncludesSelection = (sessionStartupRuntimeVersions.get(sessionId) ?? 0) >=
      (runtimeOverrideVersions.get(sessionId) ?? 0)
    if (pendingStartup) await pendingStartup.catch(() => undefined)
    if (!lifetime.current()) return
    if (conversationService.hasSession(sessionId) && !startupIncludesSelection) {
      await restartSessionWithRuntimeConfig(ws, sessionId)
      return
    }

    await commitCliRuntime(sessionId, cliRuntimeId, lifetime.current)
    if (!lifetime.current()) return
    sendToSession(sessionId, { type: CLI_RUNTIME_APPLIED_EVENT, cliRuntimeId })
  }).catch((error) => {
    if (!lifetime.current()) return
    if (cliRuntimeOverrides.has(sessionId)) {
      rejectedCliRuntimeConfigs.set(sessionId, 'The CLI runtime selection could not be applied.')
    }
    console.error(`[WS] Failed to select CLI runtime for ${sessionId}:`, error)
    sendMessage(ws, { type: 'error', message: 'Unable to apply the CLI runtime selection.', code: 'CLI_RUNTIME_CHANGE_FAILED' })
  }).finally(lifetime.release)
}

async function handleSetRuntimeConfig(
  ws: SessionConnection,
  message: Extract<ClientMessage, { type: 'set_runtime_config' }>
) {
  const { sessionId, clientRegistration: registration } = ws.data
  if (registration === null) return
  const ownsRequest = () => ws.data.clientRegistration === registration
  let committed: RuntimeOverride | undefined
  let request: RuntimeRequest | undefined = typeof message.preserveProvider === 'boolean' && validRuntimeRequestId(message.runtimeRequestId)
    ? { requester: ws, registration, id: message.runtimeRequestId } : undefined
  // A second frame already queued before the refusal cannot be a response to it.
  const rejectedAtArrival = rejectedAccountRequests.get(ws)
  // Register the transition before remote model-catalog or provider validation.
  // A user message arriving in that async admission window must wait for the
  // selected runtime instead of entering the previous provider's CLI process.
  const apply = async () => {
    if (!ownsRequest()) return
    const previousReceipt = confirmedRuntimeRequests.get(ws)
    const confirmedLive = !!request && previousReceipt?.id !== undefined && previousReceipt.id !== request.id &&
      conversationService.hasSession(sessionId) && matchesRuntimeRequest(ws, previousReceipt.id)
    const rejected = rejectedAccountRequests.get(ws)
    const reselect = rejected && rejected === rejectedAtArrival &&
      rejectedRuntimeConfigs.get(sessionId) === RUNTIME_PROVIDER_UNAVAILABLE &&
      (request ? request.id !== rejected.requestId : message.runtimeRequestId === undefined && rejected.requestId === undefined)
      ? rejected : undefined
    rejectedAccountRequests.delete(ws)
    const bound = ws.data.runtimeHost?.hasSession(sessionId)
    const launchInfo = bound ? null : await sessionService.getSessionLaunchInfo(sessionId)
    if (!ownsRequest()) return
    if (bound || (launchInfo?.executionBinding && launchInfo.executionBinding.driverId !== 'legacy-echoflow-runtime')) {
      sendError(ws, 'This session uses its bound runtime model.', 'RUNTIME_CONFIG_INVALID', request?.id)
      return
    }
    // A missing provider may fall back to the active default for durable chats,
    // but that must not disguise a forbidden provider change on a live side chat.
    if (rejectStartedSideChatProviderChange(ws, message.providerId, undefined, request)) return
    if (strictCollaborationRuntimeSessions.has(sessionId)) {
      try { await validateSessionRuntime(message) }
      catch (error) {
        if (!ownsRequest()) return
        const detail = error instanceof Error ? error.message : 'Runtime selection is unavailable'
        rejectedRuntimeConfigs.set(sessionId, detail)
        sendError(ws, detail, 'RUNTIME_CONFIG_INVALID', request?.id)
        return
      }
    }
    const normalized = await normalizeRuntimeOverrideInput(message, { sessionId, launchInfo, confirmedLive, reselect })
    if (!ownsRequest()) return
    if (normalized.ok === false) {
      confirmedRuntimeRequests.set(ws, null)
      if (normalized.conflict) rejectedAccountRequests.set(ws, { ...normalized.conflict, requestId: request?.id })
      const detail = runtimeConfigError(normalized.reason)
      rejectedRuntimeConfigs.set(sessionId, detail)
      sendError(ws, detail, 'RUNTIME_CONFIG_INVALID', request?.id)
      return
    }

    const nextOverride = normalized.override
    if (message.preserveProvider === false && message.runtimeRequestId !== undefined) {
      const original = savedRuntimeSelection(launchInfo)
      const previous = runtimeOverrides.get(sessionId)
      const recorded = original && !original.preserveProvider && matchesRuntime(message, original)
      const replay = previous?.requestedConfig && matchesRuntime(message, previous.requestedConfig)
      if (!request || (!recorded && !replay) || !nextOverride.requestedConfig || nextOverride.providerBinding) {
        return rejectRuntimeProvider(ws, request?.id)
      }
      // Verify the replacement on the same connection, retaining ordinary
      // provenance in metadata even though this one request needs an exact ACK.
      nextOverride.preserveProvider = true
      nextOverride.requireAccount = false
    }
    if (nextOverride.providerBinding && !request) request = { requester: ws, registration }
    // A peer may supersede a deferred choice or clear a session-wide error.
    // Only our own applied selection can release this socket's account guard.
    if (request) confirmedRuntimeRequests.set(ws, null)
    else confirmedRuntimeRequests.delete(ws)
    sessionService.claimPlaceholder(sessionId)
    const side = getSideChat(sessionId)
    if (side?.started) {
      const current = runtimeOverrides.get(sessionId)
      const provider = current?.providerId ?? side.launchInfo.runtimeProviderId ?? null
      const effort = current?.effort ?? side.launchInfo.effortLevel
      if (!conversationService.hasSession(sessionId) || provider !== nextOverride.providerId || (nextOverride.effort !== undefined && nextOverride.effort !== effort) || !sameRuntimeModes(current ?? side.launchInfo, nextOverride)) {
        sendError(ws, 'A temporary side chat cannot restart without losing its history. Open a new side chat to change provider or reasoning effort.',
          'SIDE_CHAT_RUNTIME_RESTART_UNAVAILABLE', request?.id)
        return
      }
      if (!await conversationService.setModel(sessionId, nextOverride.modelId)) {
        throw ApiError.conflict(RUNTIME_PROVIDER_UNAVAILABLE)
      }
      // The CLI has committed the change. A disconnect only retires the
      // private receipt, while cleanup or replacement retires this side chat.
      if (side.closed || getSideChat(sessionId) !== side || !runtimeTransitionPromises.has(sessionId) ||
          runtimeOverrides.get(sessionId) !== current) return
      rejectedRuntimeConfigs.delete(sessionId)
      committed = { ...nextOverride, ...(effort ? { effort } : {}) }
      runtimeOverrides.set(sessionId, committed)
      await persistSessionRuntimeConfig(sessionId, committed)
      if (runtimeOverrides.get(sessionId) !== committed) return
      await broadcastAppliedRuntimeConfig(sessionId, { requireLive: true, request })
      return
    }
    const wasRejected = rejectedRuntimeConfigs.delete(sessionId)
    const prevOverride = runtimeOverrides.get(sessionId)
    // An initial sync can still be reading metadata when another window
    // changes the owner. Its broadcast cannot authorize those older clients.
    const prior = prevOverride ?? savedRuntimeSelection(launchInfo)
    if (prior && hasAccountOwner(prior) && (!matchesRuntime(prior, nextOverride) ||
        prior.runtimeAccountRevision !== nextOverride.runtimeAccountRevision)) {
      for (const peer of activeSessions.get(sessionId) ?? []) {
        if (peer !== ws && !confirmedRuntimeRequests.has(peer)) confirmedRuntimeRequests.set(peer, null)
      }
    }
    if (
      !wasRejected &&
      prevOverride &&
      prevOverride.providerId === nextOverride.providerId &&
      prevOverride.modelId === nextOverride.modelId &&
      !!prevOverride.preserveProvider === !!nextOverride.preserveProvider &&
      prevOverride.providerBinding === nextOverride.providerBinding &&
      prevOverride.runtimeAccountRevision === nextOverride.runtimeAccountRevision &&
      (!nextOverride.providerBinding || !launchInfo || launchInfo.runtimePreserveProvider) &&
      prevOverride.effort === nextOverride.effort &&
      sameRuntimeModes(prevOverride, nextOverride)
    ) {
      // Replayed selections still need confirmation, including the original
      // stale provider that this request resolved to the existing runtime.
      if (nextOverride.runtimeAccountRevision && launchInfo &&
          (launchInfo.runtimeAccountRevision === undefined || !launchInfo.runtimeModelId)) {
        committed = prevOverride
        await persistSessionRuntimeConfig(sessionId, nextOverride)
        if (!ownsRequest()) return
      }
      committed = nextOverride
      runtimeOverrides.set(sessionId, nextOverride)
      const deferred = deferredRuntimeRestarts.get(sessionId)
      if (deferred) {
        deferred.runtime = nextOverride
        deferred.request = request
      } else {
        await broadcastAppliedRuntimeConfig(sessionId, { request })
      }
      return
    }

    committed = nextOverride
    runtimeOverrides.set(sessionId, nextOverride)
    runtimeOverrideVersions.set(
      sessionId,
      (runtimeOverrideVersions.get(sessionId) ?? 0) + 1,
    )

    if (shouldDeferRuntimeRestartForActiveTurn(sessionId)) {
      const liveOwner = ownerBeforeRestart(sessionId, prevOverride, launchInfo)
      deferredRuntimeRestarts.set(sessionId, { runtime: nextOverride, liveOwner, request })
      await persistSessionRuntimeConfig(sessionId, nextOverride)
      return
    }
    deferredRuntimeRestarts.delete(sessionId)

    // A spawned process is already registered before its SDK startup settles.
    // Wait for that startup before restarting, otherwise stopping it rejects
    // the first turn that is still awaiting the same startup promise.
    const pendingStartup = sessionStartupPromises.get(sessionId)
    await persistSessionRuntimeConfig(sessionId, nextOverride)
    if (runtimeOverrides.get(sessionId) !== nextOverride) return
    if (pendingStartup) {
      const startupRuntimeVersion = sessionStartupRuntimeVersions.get(sessionId) ?? 0
      const currentRuntimeVersion = runtimeOverrideVersions.get(sessionId) ?? 0
      if (startupRuntimeVersion >= currentRuntimeVersion) {
        await pendingStartup
        if (runtimeOverrides.get(sessionId) !== nextOverride) return
        await broadcastAppliedRuntimeConfig(sessionId, { requireLive: true, request })
        return
      }

      // An unsuccessful prewarm leaves the newly configured placeholder as
      // the launch owner. It still needs a confirmation for its first turn.
      await pendingStartup.catch(() => undefined)
      if (runtimeOverrides.get(sessionId) !== nextOverride) return
    }

    if (conversationService.hasSession(sessionId)) {
      await restartSessionWithRuntimeConfig(ws, sessionId, { request })
      return
    }

    await broadcastAppliedRuntimeConfig(sessionId, { request })
  }
  // Record failed reads and writes inside the transition. Waiting input must
  // observe the rejection even when the previous process is still running.
  await enqueueRuntimeTransition(sessionId, async () => {
    try {
      await apply()
    } catch {
      if (!ownsRequest()) {
        // Losing the requester retires its receipt, not an in-flight session write.
        if (committed && runtimeOverrides.get(sessionId) === committed) {
          rejectedRuntimeConfigs.set(sessionId, RUNTIME_PROVIDER_UNAVAILABLE)
        }
        return
      }
      confirmedRuntimeRequests.set(ws, null)
      rejectRuntimeProvider(ws, request?.id)
    }
  })
}

async function restartSessionWithPermissionMode(
  ws: SessionConnection,
  sessionId: string,
  mode: PermissionMode,
): Promise<void> {
  try {
    const workDir = conversationService.getSessionWorkDir(sessionId)
    markActiveAgentsStopping(sessionId)
    runtimeExitStoppedSessions.add(sessionId)
    // Approved team members are independent processes; replacing the lead's
    // process must not end their work.
    conversationService.stopSession(sessionId, { keepTeamWorkers: true })
    endReplacedCliRun(sessionId)
    await emitAuthoritativeStoppedForActiveAgents(sessionId)
    await emitStoppedForNonAgentTasksAfterRuntimeExit(sessionId)

    // Launch with the requested mode in-memory. Persist it only after startup
    // succeeds so a failed bypass restart cannot leave dangerous metadata.
    const runtimeSettings = {
      ...await getRuntimeSettings(sessionId),
      permissionMode: mode,
    }
    const sdkUrl = buildSdkWebSocketUrl(ws, sessionId)
    await conversationService.startSession(sessionId, workDir, sdkUrl, runtimeSettings)
    if (!agentStopRequestedSessions.has(sessionId)) {
      runtimeExitStoppedSessions.delete(sessionId)
      runtimeExitFailedSessions.delete(sessionId)
    }

    await commitConfirmedPermissionMode(sessionId, mode, workDir)
    sendToSession(sessionId, { type: 'status', state: 'idle' })
    console.log(`[WS] Restarted CLI for ${sessionId} with permission mode: ${mode}`)
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    void diagnosticsService.recordEvent({
      type: 'permission_restart_failed',
      severity: 'error',
      sessionId,
      summary: errMsg,
      details: { mode, error: err },
    })
    console.error(`[WS] Failed to restart CLI for ${sessionId}: ${errMsg}`)
    sendMessage(ws, {
      type: 'error',
      message: await buildSessionStartupDiagnosticMessage(
        sessionId,
        `Failed to restart session with new permission mode: ${errMsg}`,
      ),
      code: 'CLI_RESTART_FAILED',
    })
    sendMessage(ws, { type: 'status', state: 'idle' })
  } finally {
    // A disconnect watcher was bound to the replaced runtime's output.
    scheduleDisconnectedSessionCleanupIfIdle(sessionId)
  }
}

async function commitConfirmedPermissionMode(
  sessionId: string,
  mode: PermissionMode,
  knownWorkDir?: string | null,
): Promise<void> {
  const persisted = await persistSessionPermissionMode(sessionId, mode, knownWorkDir)
  if (!persisted) {
    throw new Error(`Unable to persist confirmed permission mode: ${mode}`)
  }
  conversationService.recordSessionPermissionMode(sessionId, mode)
  sendToSession(sessionId, { type: 'permission_mode_changed', mode })
}

async function persistSessionPermissionMode(
  sessionId: string,
  mode: string,
  knownWorkDir?: string | null,
): Promise<boolean> {
  const workDir =
    knownWorkDir ||
    conversationService.getSessionWorkDir(sessionId) ||
    await sessionService.getSessionWorkDir(sessionId).catch(() => null)

  if (!workDir) return false

  await sessionService.appendSessionMetadata(sessionId, {
    workDir,
    permissionMode: mode,
  })
  return true
}

async function persistLegacyAccount(sessionId: string, runtime: RuntimeOverride, info: SessionLaunchInfo) {
  if (info.runtimeProviderId !== runtime.providerId || (info.runtimeModelId && info.runtimeModelId !== runtime.modelId) ||
      (info.runtimeAccountRevision !== undefined && info.runtimeAccountRevision !== runtime.runtimeAccountRevision)) {
    throw unavailableRuntimeProvider()
  }
  if (info.runtimeAccountRevision !== undefined) return info
  // A marker-only patch preserves historical effort, modes and model aliases.
  await sessionService.appendSessionMetadata(sessionId, {
    workDir: info.workDir, runtimeProviderId: runtime.providerId,
    runtimePreserveProvider: true, runtimeAccountRevision: runtime.runtimeAccountRevision,
  })
  const saved = await getCliDeliveryLaunch(sessionId)
  if (!saved || saved.workDir !== info.workDir || saved.runtimeProviderId !== runtime.providerId ||
      saved.runtimeAccountRevision !== runtime.runtimeAccountRevision ||
      (saved.runtimeModelId && saved.runtimeModelId !== runtime.modelId)) throw unavailableRuntimeProvider()
  return saved
}

async function rememberLegacyAccount(sessionId: string, runtime: RuntimeOverride, info: SessionLaunchInfo | null) {
  if (!runtime.runtimeAccountRevision || !info?.runtimeProviderId) return
  const pending = legacyAccountWrites.get(sessionId)
  if (pending && pending.write === runtimeTransitionPromises.get(sessionId)) {
    const owner = pending.runtime
    if (!matchesRuntime(runtime, owner) || owner.providerBinding !== runtime.providerBinding ||
        owner.runtimeAccountRevision !== runtime.runtimeAccountRevision) throw unavailableRuntimeProvider()
    return pending.write
  }
  if (info.runtimeAccountRevision !== undefined) return
  const write: Promise<void> = enqueueRuntimeTransition(sessionId, async () => {
    const latest = await getCliDeliveryLaunch(sessionId)
    if (legacyAccountWrites.get(sessionId)?.write !== write ||
        !latest || migrationMaintenance.isActive || latest.workDir !== info.workDir ||
        latest.runtimePreserveProvider === false) throw unavailableRuntimeProvider()
    const saved = await persistLegacyAccount(sessionId, runtime, latest)
    // An edit may have replaced the account while the metadata was written.
    if (typeof await resolveRuntimeProvider(runtime, saved) === 'string') throw unavailableRuntimeProvider()
  })
  legacyAccountWrites.set(sessionId, { write, runtime })
  try {
    await migrationMaintenance.track(write)
  } finally {
    if (legacyAccountWrites.get(sessionId)?.write === write) legacyAccountWrites.delete(sessionId)
  }
}

async function persistSessionRuntimeConfig(
  sessionId: string,
  runtime: RuntimeOverride,
  permissionMode?: PermissionMode,
): Promise<void> {
  const selected = runtimeOverrides.get(sessionId)
  const workDir =
    conversationService.getSessionWorkDir(sessionId) ||
    await sessionService.getSessionWorkDir(sessionId).catch(() => null)

  if (!workDir || (selected && runtimeOverrides.get(sessionId) !== selected)) return

  await sessionService.appendSessionMetadata(sessionId, {
    workDir,
    ...(permissionMode ? { permissionMode } : {}),
    runtimeProviderId: runtime.providerId,
    runtimeModelId: runtime.modelId,
    // The durable marker records an account, not an exact-match request
    // made for an ordinary provider by an older client.
    ...(runtime.preserveProvider !== undefined && { runtimePreserveProvider: !!runtime.providerBinding }),
    ...(runtime.runtimeAccountRevision && { runtimeAccountRevision: runtime.runtimeAccountRevision }),
    ...(runtime.effort ? { effortLevel: runtime.effort } : {}),
    ...(runtime.providerId === null ? readRuntimeModes(runtime) : {}),
    openAIFastMode: isOpenAIOfficialProviderId(runtime.providerId) && runtime.openAIFastMode === true,
  })
}

function matchesRuntime(runtime: RuntimeOverride, actual: Pick<RuntimeOverride, 'providerId' | 'modelId'> | undefined) {
  return actual?.providerId === runtime.providerId && actual.modelId === runtime.modelId
}

function matchesRuntimeRequest(ws: SessionConnection, requestId: string | undefined): boolean {
  const { sessionId } = ws.data
  const receipt = confirmedRuntimeRequests.get(ws)
  // An unnumbered body must still match the last account this socket chose.
  if (receipt === undefined) return requestId === undefined
  if (receipt === null) return false
  // Switching only the CLI also increments the configuration version. Legacy
  // sockets bind to the actual account and model, numbered receipts to both.
  if (receipt.id !== undefined && receipt.version !== (runtimeOverrideVersions.get(sessionId) ?? 0)) return false
  const selected = runtimeOverrides.get(sessionId)
  return (requestId === undefined || receipt.id === requestId) && !!selected && activeSessions.get(sessionId)?.has(ws) === true &&
    !ws.data.runtimeHost?.hasSession(sessionId) &&
    receipt.runtime.providerBinding === selected.providerBinding &&
    receipt.runtime.runtimeAccountRevision === selected.runtimeAccountRevision && matchesRuntime(receipt.runtime, selected)
}

function matchesRuntimeOwner(
  sessionId: string, runtime: RuntimeOverride, running: boolean, info: SessionLaunchInfo | null,
) {
  if (running) return matchesRuntime(runtime, conversationService.getSessionRuntimeSelection(sessionId))
  // Before the first transcript exists the validated WS override owns the next
  // launch. A record with a provider alone inherits that provider's main model.
  const saved = savedRuntimeSelection(info)
  if (!saved) return !info?.transcriptMessageCount && matchesRuntime(runtime, runtimeOverrides.get(sessionId))
  return saved.providerId === runtime.providerId && (!saved.modelId || matchesRuntime(runtime, saved))
}

async function readCliRuntime(
  sessionId: string, selection: RuntimeOverride | undefined, wasRunning: boolean, launchInfo: SessionLaunchInfo | null = null,
) {
  const live = !selection ? liveRuntimeSelection(sessionId) : undefined
  // A deferred model belongs to the next turn. Its metadata cannot replace
  // the binding captured by a turn that is still preparing its attachments.
  const readOwner = selection
    ? selection.runtimeAccountRevision !== undefined && !deferredRuntimeRestarts.has(sessionId)
    : wasRunning && (live || conversationService.getSessionWorkDir(sessionId))
  const saved = launchInfo ?? (readOwner ? await sessionService.getSessionLaunchInfo(sessionId) : null)
  const expected = selection ?? savedRuntimeSelection(saved) ?? live
  return { stored: expected && await readRuntimeProvider(expected, saved), saved }
}

async function resolveCliRuntime(sessionId: string, selection: RuntimeOverride | undefined, wasRunning: boolean) {
  const { stored } = await readCliRuntime(sessionId, selection, wasRunning)
  return stored && currentRuntimeProvider(stored)
}

async function broadcastAppliedRuntimeConfig(
  sessionId: string,
  { requireLive, request, rejectApproval }: {
    requireLive?: boolean
    request?: RuntimeRequest
    rejectApproval?: () => void
  } = {},
): Promise<boolean> {
  const runtime = runtimeOverrides.get(sessionId)
  if (!runtime || rejectedRuntimeConfigs.has(sessionId)) return true
  const running = requireLive || conversationService.hasSession(sessionId)
  const info = runtime.preserveProvider ? await sessionService.getSessionLaunchInfo(sessionId) : null
  const available = runtime.preserveProvider ? await resolveRuntimeProvider(runtime, info) : runtime
  // A retired selection cannot be broadcast with a new session's version.
  if (runtimeOverrides.get(sessionId) !== runtime) return false
  const verify = runtime.preserveProvider || (running && conversationService.getSessionRuntimeSelection(sessionId))
  if (typeof available === 'string' || (verify && !matchesRuntimeOwner(sessionId, runtime, running, info))) {
    rejectedRuntimeConfigs.set(sessionId, RUNTIME_PROVIDER_UNAVAILABLE)
    if (rejectApproval) rejectApproval()
    else if (request) sendRuntimeTransitionError(request.requester, RUNTIME_PROVIDER_UNAVAILABLE, 'RUNTIME_CONFIG_INVALID', request)
    else sendToSession(sessionId, { type: 'error', code: 'RUNTIME_CONFIG_INVALID', message: RUNTIME_PROVIDER_UNAVAILABLE })
    return false
  }
  const snapshot = appliedRuntimeConfig(sessionId, runtime)
  for (const client of activeSessions.get(sessionId) ?? []) {
    if (request?.requester === client && request.registration === client.data.clientRegistration) {
      confirmedRuntimeRequests.set(client, { id: request.id, version: runtimeOverrideVersions.get(sessionId) ?? 0, runtime })
      sendMessage(client, appliedRuntimeConfig(sessionId, runtime, request.id))
    } else {
      sendMessage(client, snapshot)
    }
  }
  return true
}

function appliedRuntimeConfig(sessionId: string, runtime: RuntimeOverride, requestId?: string): ServerMessage {
  return {
    type: RUNTIME_CONFIG_APPLIED_EVENT,
    ...(requestId && { runtimeRequestId: requestId }),
    configVersion: runtimeOverrideVersions.get(sessionId) ?? 0,
    ...(runtime.requestedConfig ? { requestedConfig: runtime.requestedConfig } : {}),
    providerId: runtime.providerId,
    modelId: runtime.modelId,
    ...(runtime.effort ? { effortLevel: runtime.effort } : {}),
    ...(runtime.providerId === null ? readRuntimeModes(runtime) : {}),
    ...(isOpenAIOfficialProviderId(runtime.providerId)
      ? { openAIFastMode: runtime.openAIFastMode === true } : {}),
  }
}

async function resolveRuntimeRestartWorkDir(sessionId: string): Promise<string> {
  const activeWorkDir = conversationService.getSessionWorkDir(sessionId)
  if (activeWorkDir) return activeWorkDir

  const persistedWorkDir = await sessionService.getSessionWorkDir(sessionId).catch(() => null)
  if (persistedWorkDir) return persistedWorkDir

  throw new Error(`Unable to resolve working directory for session: ${sessionId}`)
}

async function commitCliRuntime(
  sessionId: string,
  cliRuntimeId: ClaudeCodeRuntimeId,
  current: () => boolean,
  knownWorkDir?: string,
): Promise<void> {
  const workDir = knownWorkDir ?? await resolveRuntimeRestartWorkDir(sessionId)
  if (!current()) return
  resolveClaudeCodeRuntimePath(cliRuntimeId)
  await sessionService.appendSessionMetadata(sessionId, { workDir, cliRuntimeId })
}

async function restartSessionWithRuntimeConfig(
  ws: SessionConnection,
  sessionId: string,
  { errorRecipient = ws, signal, request }: {
    errorRecipient?: SessionConnection
    signal?: AbortSignal
    request?: RuntimeRequest
  } = {},
): Promise<boolean> {
  const cliRuntimeId = cliRuntimeOverrides.get(sessionId)
  // A restart already committed to the session survives an ordinary disconnect.
  // Terminal cleanup removes its selection, even if the ID is immediately reused.
  const selection = runtimeOverrides.get(sessionId)
  const lifetime = holdRuntimeSession(sessionId)
  let sessionClosed = false
  const retired = () => sessionClosed || !lifetime.current() ||
    (selection !== undefined && runtimeOverrides.get(sessionId) !== selection)
  const cancelled = () => signal?.aborted || migrationMaintenance.isActive || retired()
  try {
    const workDir = await resolveRuntimeRestartWorkDir(sessionId)
    if (cancelled()) return false
    const runtimeSettings = await getRuntimeSettings(sessionId)
    if (cancelled()) return false
    // Revalidate deferred selections before stopping or writing anything.
    try {
      resolveClaudeCodeRuntimePath(runtimeSettings.cliRuntimeId)
    } catch {
      rejectedCliRuntimeConfigs.set(sessionId, 'The selected CLI runtime is unavailable.')
      sendRuntimeTransitionError(errorRecipient, 'Unable to select the requested CLI runtime.', 'CLI_RUNTIME_INVALID', request)
      return false
    }
    const startupSettings = {
      ...runtimeSettings,
      ...(signal ? { startupSignal: signal } : {}),
      ...(cliRuntimeId ? { persistCliRuntimeId: false } : {}),
      ...(hasStoppedTurnBoundary(sessionId) || interruptedSessionChats.has(sessionId)
        ? { resumeInterruptedTurn: false } : {}),
    }
    markActiveAgentsStopping(sessionId)
    runtimeExitStoppedSessions.add(sessionId)
    // Approved team members are independent processes; replacing the lead's
    // process must not end their work.
    conversationService.stopSession(sessionId, { keepTeamWorkers: true })
    endReplacedCliRun(sessionId)
    await emitAuthoritativeStoppedForActiveAgents(sessionId)
    if (retired()) return false
    await emitStoppedForNonAgentTasksAfterRuntimeExit(sessionId)

    if (cancelled()) return false
    const sdkUrl = buildSdkWebSocketUrl(ws, sessionId)
    await conversationService.startSession(sessionId, workDir, sdkUrl, startupSettings)
    if (cancelled()) return false
    if (cliRuntimeId) {
      await commitCliRuntime(sessionId, cliRuntimeId, lifetime.current, workDir)
      if (cancelled()) return false
    }
    bindSessionTurnObserver(sessionId)
    bindAllClientSessionOutputs(sessionId)
    runtimeExitStoppedSessions.delete(sessionId)
    runtimeExitFailedSessions.delete(sessionId)

    if (cliRuntimeId) sendToSession(sessionId, { type: CLI_RUNTIME_APPLIED_EVENT, cliRuntimeId })
    if (!await broadcastAppliedRuntimeConfig(sessionId, { requireLive: true, request })) return false
    if (retired()) return false
    sendMessage(ws, { type: 'status', state: 'idle' })
    console.log(`[WS] Restarted CLI for ${sessionId} with runtime override`)
    return true
  } catch (err) {
    sessionClosed = err instanceof ConversationStartupError && err.code === 'SESSION_DELETED'
    if (cancelled()) return false
    if (err instanceof ApiError && err.code === 'RUNTIME_CONFIG_INVALID') {
      rejectedRuntimeConfigs.set(sessionId, RUNTIME_PROVIDER_UNAVAILABLE)
      sendRuntimeTransitionError(errorRecipient, RUNTIME_PROVIDER_UNAVAILABLE, 'RUNTIME_CONFIG_INVALID', request)
      sendMessage(ws, { type: 'status', state: 'idle' })
      return false
    }
    const errMsg = err instanceof Error ? err.message : String(err)
    const runtime = runtimeOverrides.get(sessionId)
    void diagnosticsService.recordEvent({
      type: 'runtime_config_restart_failed',
      severity: 'error',
      sessionId,
      summary: errMsg,
      details: { runtimeOverride: runtime && appliedRuntimeConfig(sessionId, runtime), error: err },
    })
    console.error(`[WS] Failed to restart CLI for ${sessionId} after runtime override: ${errMsg}`)
    if (cliRuntimeId) rejectedCliRuntimeConfigs.set(sessionId, 'The CLI runtime selection could not be applied.')
    else rejectedRuntimeConfigs.set(sessionId, 'The execution model could not be applied.')
    const detail = await buildSessionStartupDiagnosticMessage(sessionId, `Failed to switch provider/model: ${errMsg}`)
    if (cancelled()) return false
    sendRuntimeTransitionError(errorRecipient, detail, 'CLI_RESTART_FAILED', request)
    sendMessage(ws, { type: 'status', state: 'idle' })
    return false
  } finally {
    // A disconnect watcher was bound to the replaced runtime's output.
    const shouldScheduleCleanup = !retired()
    lifetime.release()
    if (shouldScheduleCleanup) scheduleDisconnectedSessionCleanupIfIdle(sessionId)
  }
}

function currentStopTurnId(sessionId: string): string | null {
  return activeUserTurns.get(sessionId)?.expectedReplayUuid ??
    executingInputUuids.get(sessionId)?.replyUuids.at(-1) ??
    engineOutputs.get(sessionId)?.stopTurnId ?? null
}

function rejectChangedStop(ws: SessionConnection) {
  sendError(ws, 'The stop target changed. Check the current task and try again.', 'STOP_TARGET_CHANGED')
}

async function handleTargetedStop(ws: SessionConnection, target: StopTarget): Promise<void> {
  const { sessionId } = ws.data
  const reject = () => rejectChangedStop(ws)
  if (target?.sessionId !== sessionId || (!target.team && !target.turnId)) return reject()
  const plan = await withTimeout(findTeamPlanForSession(sessionId), 10_000, 'Stop target lookup timed out')
    .catch(() => undefined)
  if (!activeSessions.get(sessionId)?.has(ws)) return
  if (plan === undefined) return reject()
  let stopTeam: TeamPlanRecord | undefined
  if (target.team !== undefined) {
    if (!plan || !target.team || plan.sessionId !== sessionId ||
        plan.incarnationId !== target.team.incarnationId || plan.planId !== target.team.planId ||
        plan.parentPlanId !== target.team.parentPlanId) return reject()
    const { approval } = target.team
    if (plan.approvedSnapshot) {
      if (!approval || approval.requestId !== plan.approvedSnapshot.requestId ||
          approval.revision !== plan.approvedSnapshot.revision) return reject()
    } else if (approval != null || (plan.parentPlanId && (plan.state === 'launching' || plan.state === 'running'))) {
      return reject()
    }
    stopTeam = plan
  } else if (teamStopTarget(plan) || listTeamPlanRuntimeParentIds().includes(sessionId)) {
    return reject()
  }
  // The lead may have started a replacement while the plan was being read.
  if (migrationMaintenance.isActive || target.turnId !== currentStopTurnId(sessionId)) return reject()
  if (target.forRewind && (!target.turnId || hasPendingSessionApprovals(sessionId) ||
      hasUnsettledApprovalTransition(sessionId) || hasActiveBackgroundTasks(sessionId) ||
      hasActiveTeamWorkForParent(sessionId) || sessionRewinds.has(sessionId))) return reject()
  if (target.turnId === null && (hasLiveUserTurnForClient(sessionId) || engineOutputs.has(sessionId))) return reject()
  sendMessage(ws, { type: 'stop_accepted' })
  handleStopGeneration(ws, { reapBackgroundTasks: true, stopTeam })
}

function handleStopGeneration(
  ws: SessionConnection,
  options: { reapBackgroundTasks?: boolean; stopTeam?: TeamPlanRecord; planApproval?: PlanApproval } = {},
) {
  const { sessionId } = ws.data
  const stoppedTurn = activeUserTurns.get(sessionId)
  if (stoppedTurn?.scheduledDelivery && !stoppedTurn.scheduledDelivery.owner.isCurrent()) return
  cancelPlanApprovals(sessionId, options.planApproval)
  emitSessionTurnEvent({ type: 'stopped', sessionId })
  // A reservation before the socket write owns no CLI work to interrupt.
  const stopBackground = options.reapBackgroundTasks &&
    (activeAgentTasks.get(sessionId)?.size || activeNonAgentTasks.get(sessionId)?.size)
  if (stoppedTurn?.scheduledTask && !stoppedTurn.messageSent && !options.stopTeam && !stopBackground) {
    stoppedTurn.cancelled = true
    releaseUserTurnWithoutResult(sessionId, stoppedTurn)
    mobileActivityClock.finish(sessionId)
    sendToSession(sessionId, { type: 'status', state: 'idle' })
    return
  }
  stoppedTurn?.localController?.abort()
  const interruptedInput = executingInputUuids.get(sessionId)
  ws.data.browserSessions?.end(sessionId, undefined, true)
  const queuedOrdinaryTurn = stoppedTurn?.messageSent && !stoppedTurn.collaborationAck && !stoppedTurn.scheduledTask &&
    (interruptedInput ? belongsToEarlierInput(sessionId, stoppedTurn) : stoppedTurn.waitingAfterEarlierResult === true)
  const agentTasks = [...(activeAgentTasks.get(sessionId)?.values() ?? [])]
  // A user-issued Stop ends the whole session's work. Background shell tasks
  // (Bash/PowerShell run_in_background) are tracked as non-Agent tasks, which
  // the Agent-stop bookkeeping below never touches — left alone they keep
  // running after the user asked everything to stop, and keep the CLI alive.
  // Programmatic stops (stopSessionTurn, runtime-config restart) stay narrow.
  const backgroundTasks = options.reapBackgroundTasks === true
    ? [...(activeNonAgentTasks.get(sessionId)?.values() ?? [])]
    : []
  const backgroundTaskIds = backgroundTasks.map((task) => task.taskId)
  console.log(`[WS] Stop generation requested for session: ${sessionId}`)

  if (!stoppedTurn?.messageSent) {
    const engine = engineOutputs.get(sessionId)
    if (engine && isCurrentRuntime(engine.host, sessionId, engine.owner)) {
      void engine.host.interrupt(sessionId).catch(() => {})
    }
  }
  if (stoppedTurn) {
    sessionStopRequested.add(sessionId)
    if (stoppedTurn.messageSent && stoppedTurn.runtimeHost?.hasSession(sessionId)) {
      void stoppedTurn.runtimeHost.interrupt(sessionId).catch(() => {})
    }
  }
  if (stoppedTurn || agentTasks.length > 0) {
    const computerUseRequestIds = computerUseApprovalService
      .getPendingRequests(sessionId)
      .map((request) => request.requestId)
    computerUseApprovalService.cancelSession(sessionId)
    for (const requestId of computerUseRequestIds) {
      sendToSession(sessionId, {
        type: 'permission_resolved',
        requestId,
        permissionType: 'computer_use',
        allowed: false,
      })
    }
  }
  agentStopRequestedSessions.add(sessionId)
  legacyQueuedSessionChats.delete(sessionId)
  terminalSessionChatStates.delete(sessionId)
  interruptedSessionChats.add(sessionId)

  // A turn can be registered while title metadata, CLI startup, or the send
  // acknowledgement is still pending. Revoke that admission token so the
  // suspended handler cannot resume after Stop and enqueue work (or clear the
  // Agent stop latch) behind the user's explicit cancellation.
  if (stoppedTurn && !stoppedTurn.messageSent) {
    stoppedTurn.cancelled = true
    stoppedTurn.replacementAfterStop = false
    if (stoppedTurn.nativeDispatch === 'writing') stoppedTurn.nativeDispatch = 'stopped'
    if (!stoppedTurn.nativeDispatch) releaseUserTurnWithoutResult(sessionId, stoppedTurn)
  } else if (stoppedTurn) {
    stoppedTurn.cancelled = !queuedOrdinaryTurn
    stoppedTurn.replacementAfterStop = queuedOrdinaryTurn === true
  }

  void Promise.allSettled(
    agentTasks.map((task) => requestStopTrackedAgentTask(sessionId, task, ws)),
  )

  if (options.reapBackgroundTasks) nonAgentStopRequestedSessions.add(sessionId)
  for (const taskId of backgroundTaskIds) {
    stopTrackedBackgroundTask(sessionId, taskId)
  }

  const interrupt = () => {
    if (options.planApproval) return conversationService.sendInterrupt(sessionId, 'lead-only')
    if (options.stopTeam) return conversationService.sendInterrupt(sessionId, options.stopTeam)
    return conversationService.sendInterrupt(sessionId)
  }
  let interruptSent = false
  if (
    stoppedTurn &&
    conversationService.hasSession(sessionId) &&
    (!stoppedTurn.messageSent || !stoppedTurn.interruptBoundaryPending)
  ) {
    // First try graceful interrupt via SDK control message
    if (stoppedTurn.messageSent) addPendingInterruptedTurnResult(sessionId)
    try {
      interruptSent = interrupt()
    } catch (error) {
      if (!stoppedTurn.scheduledDelivery) throw error
      console.error('[WS] Scheduled interrupt failed, awaiting forced stop', error)
    }
    if (stoppedTurn.messageSent) {
      if (interruptSent) {
        stoppedTurn.interruptBoundaryPending = options.planApproval ? 'lead-only' : true
      } else {
        removePendingInterruptedTurnResult(sessionId)
      }
    }
  } else if (options.stopTeam || stoppedTurn?.interruptBoundaryPending === 'lead-only' ||
      (!stoppedTurn && conversationService.hasSession(sessionId))) {
    // The leader can already be idle while approved process teammates still
    // run or await readiness. Both UI and programmatic Stop revoke those workers.
    if (stoppedTurn?.interruptBoundaryPending === 'lead-only') stoppedTurn.interruptBoundaryPending = true
    interruptSent = interrupt()
  }

  if (
    (stoppedTurn || agentTasks.length > 0 || backgroundTaskIds.length > 0) &&
    conversationService.hasSession(sessionId)
  ) {
    // Force-kill if still running after 3 seconds
    setTimeout(() => {
      if (stoppedTurn?.scheduledDelivery && (!stoppedTurn.scheduledDelivery.owner.isCurrent() ||
        activeUserTurns.get(sessionId) !== stoppedTurn)) return
      const stoppedForegroundStillCurrent = Boolean(
        stoppedTurn &&
        stoppedTurn.cancelled &&
        (
          activeUserTurns.get(sessionId) === stoppedTurn ||
          (
            stoppedTurn.sendStarted === true &&
            !stoppedTurn.scheduledTask &&
            !stoppedTurn.messageSent &&
            !activeUserTurns.has(sessionId)
          )
        ),
      )
      const stoppedAgentsStillActive =
        agentStopRequestedSessions.has(sessionId) &&
        activeUserTurns.get(sessionId)?.replacementAfterStop !== true &&
        [...(activeAgentTasks.get(sessionId)?.values() ?? [])].some(
          (task) => !task.localStopConfirmed,
        )
      const currentTurn = activeUserTurns.get(sessionId)
      const stoppedBackgroundStillActive =
        nonAgentStopRequestedSessions.has(sessionId) &&
        (!currentTurn || currentTurn === stoppedTurn) &&
        backgroundTasks.some((task) =>
          activeNonAgentTasks.get(sessionId)?.get(task.taskId) === task &&
          !task.localStopConfirmed,
        )
      const interruptedInputStillRunning = queuedOrdinaryTurn && interruptedInput && executingInputUuids.get(sessionId) === interruptedInput
      if (
        (stoppedForegroundStillCurrent || interruptedInputStillRunning || stoppedAgentsStillActive || stoppedBackgroundStillActive) &&
        !migrationMaintenance.isActive &&
        conversationService.hasSession(sessionId)
      ) {
        console.log(`[WS] Force-killing CLI subprocess for session: ${sessionId}`)
        forceStopSharedRuntimeForAgentCancellation(sessionId, Boolean(options.stopTeam || options.planApproval))
        void emitAuthoritativeStoppedForActiveAgents(sessionId)
      }
    }, 3_000)
  }

  // A bound turn drains tool results and commits history before releasing admission.
  // Clients can send their next queued message as soon as they see idle.
  if (!stoppedTurn?.runtimeHost || (!stoppedTurn.messageSent && !stoppedTurn.nativeDispatch)) {
    sendToSession(sessionId, { type: 'status', state: 'idle' })
  }
  return interruptSent
}

async function handleStopBackgroundTask(
  ws: SessionConnection,
  message: Extract<ClientMessage, { type: 'stop_background_task' }>,
): Promise<void> {
  const { sessionId } = ws.data
  const taskId = typeof message.taskId === 'string' ? message.taskId.trim() : ''

  if (!taskId) {
    sendMessage(ws, {
      type: 'background_task_stop_failed',
      taskId,
      message: 'Background task id is required',
    })
    return
  }

  await requestStopBackgroundTask(ws, taskId)
}

async function requestStopBackgroundTask(
  ws: SessionConnection,
  taskId: string,
): Promise<void> {
  const { sessionId } = ws.data
  const trackedAgent = activeAgentTasks.get(sessionId)?.get(taskId)
  if (trackedAgent) {
    await requestStopTrackedAgentTask(sessionId, trackedAgent, ws)
    return
  }

  const tracked = activeNonAgentTasks.get(sessionId)?.get(taskId)
  if (tracked?.localStopConfirmed) {
    await emitAuthoritativeNonAgentStopped(sessionId, tracked)
    return
  }
  // With no CLI process, nothing is running the task any more (it only survives
  // in the history of an exited or external CLI run), so Stop converges it to a
  // terminal record instead of failing with "CLI session is not running".
  if (!conversationService.hasSession(sessionId)) {
    await convergeEvictedBackgroundTaskStop(sessionId, taskId)
    return
  }
  if (tracked) tracked.stopRequested = true
  try {
    const response = await conversationService.requestControl(sessionId, {
      subtype: 'stop_task',
      task_id: taskId,
    })
    if (activeNonAgentTasks.get(sessionId)?.get(taskId) !== tracked) return
    if (response?.reason === 'not_found') {
      await convergeEvictedBackgroundTaskStop(sessionId, taskId)
    } else if (tracked && !tracked.localStopConfirmed &&
      activeNonAgentTasks.get(sessionId)?.get(taskId) === tracked) {
      tracked.localStopConfirmed = true
      tracked.terminalStatus = 'stopped'
      await emitAuthoritativeNonAgentStopped(sessionId, tracked)
    }
  } catch (error) {
    reportBackgroundTaskStopFailure(sessionId, ws, taskId, error)
  }
}

function stopTrackedBackgroundTask(sessionId: string, taskId: string): void {
  const task = activeNonAgentTasks.get(sessionId)?.get(taskId)
  if (!task || task.stopRequested || task.localStopConfirmed) return
  task.stopRequested = true
  void migrationMaintenance.track(conversationService
    .requestControl(sessionId, { subtype: 'stop_task', task_id: taskId })
    .then((response) => {
      if (activeNonAgentTasks.get(sessionId)?.get(taskId) !== task) return
      if (response?.reason === 'not_found') {
        return convergeEvictedBackgroundTaskStop(sessionId, taskId)
      }
      if (!task.localStopConfirmed && activeNonAgentTasks.get(sessionId)?.get(taskId) === task) {
        task.localStopConfirmed = true
        task.terminalStatus = 'stopped'
        return emitAuthoritativeNonAgentStopped(sessionId, task)
      }
    })
    .catch((error) => {
      console.warn(
        `[WS] Failed to stop background task ${taskId} for session ${sessionId}:`,
        error,
      )
    }))
}

function stopLateNonAgentTaskIfRequested(
  sessionId: string,
  lifecycle: CliBackgroundTaskLifecycle | null,
): void {
  if (!lifecycle?.running || isAgentTaskType(lifecycle.taskType) ||
    !nonAgentStopRequestedSessions.has(sessionId) || runtimeExitStoppedSessions.has(sessionId)) return
  const task = activeNonAgentTasks.get(sessionId)?.get(lifecycle.taskId)
  if (!task || task.stopRequested) return
  if (!conversationService.hasSession(sessionId)) {
    runtimeExitStoppedSessions.add(sessionId)
    runtimeExitFailedSessions.add(sessionId)
    void emitStoppedForNonAgentTasksAfterRuntimeExit(sessionId, 'failed')
    return
  }
  const stoppedTurn = activeUserTurns.get(sessionId)
  stopTrackedBackgroundTask(sessionId, lifecycle.taskId)
  // A queued shell start can arrive after the original Stop's task snapshot.
  // Its fallback belongs to that Stop, never to a newly admitted user turn.
  setTimeout(() => {
    const currentTurn = activeUserTurns.get(sessionId)
    if (migrationMaintenance.isActive || !nonAgentStopRequestedSessions.has(sessionId) ||
      (currentTurn && currentTurn !== stoppedTurn) || currentTurn?.replacementAfterStop ||
      activeNonAgentTasks.get(sessionId)?.get(task.taskId) !== task ||
      task.localStopConfirmed || !conversationService.hasSession(sessionId)) return
    forceStopSharedRuntimeForAgentCancellation(sessionId)
    void emitAuthoritativeStoppedForActiveAgents(sessionId)
  }, 3_000)
}

function convergeEvictedBackgroundTaskStop(sessionId: string, taskId: string): Promise<boolean> {
  let tracked = activeNonAgentTasks.get(sessionId)?.get(taskId)
  if (!tracked) {
    tracked = { taskId, toolUseId: taskId }
    let tasks = activeNonAgentTasks.get(sessionId)
    if (!tasks) {
      tasks = new Map()
      activeNonAgentTasks.set(sessionId, tasks)
    }
    tasks.set(taskId, tracked)
  }
  if (!tracked.localStopConfirmed || !tracked.terminalStatus) {
    tracked.terminalStatus = 'stopped'
    tracked.terminalMessage = true
  }
  tracked.localStopConfirmed = true
  return emitAuthoritativeNonAgentStopped(sessionId, tracked)
}

const AGENT_STOP_CONTROL_TIMEOUT_MS = 3_000

const AUTHORITATIVE_STOP_PERSIST_ATTEMPTS = 3

const AUTHORITATIVE_STOP_PERSIST_TIMEOUT_MS = 1_000

const AGENT_STOP_FINALIZATION_RETRY_DELAYS_MS = [250, 500] as const

async function requestStopTrackedAgentTask(
  sessionId: string,
  task: ActiveAgentTaskState,
  ws?: SessionConnection,
): Promise<void> {
  const current = activeAgentTasks.get(sessionId)?.get(task.taskId)
  if (!current) return
  current.stopIntent = true
  if (current.stopRequested) {
    if (!conversationService.hasSession(sessionId)) {
      current.localStopConfirmed = true
      await emitAuthoritativeAgentStopped(sessionId, current, ws)
    }
    return
  }

  clearAgentStopFinalizationRetry(current)
  current.finalizationRetryCount = 0
  current.stopFailureMessage = undefined
  current.stopRequested = true
  if (current.localStopConfirmed) {
    await emitAuthoritativeAgentStopped(sessionId, current, ws)
    return
  }

  // Start strict remote cancellation immediately instead of waiting for the
  // CLI control channel. The CLI stop closes the local poller; the archive
  // result remains the authority for whether a remote Agent is terminal.
  const remoteArchiveAttempt = current.taskType === 'remote_agent'
    ? ensureRemoteAgentArchive(sessionId, current)
    : undefined

  if (!conversationService.hasSession(sessionId)) {
    current.localStopConfirmed = true
    await emitAuthoritativeAgentStopped(sessionId, current, ws)
    return
  }

  let controlError: unknown
  try {
    await conversationService.requestControl(sessionId, {
      subtype: 'stop_task',
      task_id: current.taskId,
    }, AGENT_STOP_CONTROL_TIMEOUT_MS)
  } catch (error) {
    controlError = error
  }

  const latest = activeAgentTasks.get(sessionId)?.get(current.taskId)
  if (latest !== current) return
  if (controlError === undefined || !conversationService.hasSession(sessionId)) {
    current.localStopConfirmed = true
  }

  if (current.taskType === 'remote_agent') {
    // A force-kill or a newer retry may have replaced this archive attempt.
    if (current.remoteArchive !== remoteArchiveAttempt) return
    const finalized = await emitAuthoritativeAgentStopped(sessionId, current, ws)
    if (
      !finalized &&
      !current.localStopConfirmed &&
      shouldForceStopLatchedAgent(sessionId) &&
      activeAgentTasks.get(sessionId)?.get(current.taskId) === current &&
      conversationService.hasSession(sessionId)
    ) {
      forceStopSharedRuntimeForAgentCancellation(sessionId)
      current.localStopConfirmed = true
    }
    return
  }

  if (current.localStopConfirmed) {
    await emitAuthoritativeAgentStopped(sessionId, current, ws)
    return
  }

  if (
    shouldForceStopLatchedAgent(sessionId) &&
    conversationService.hasSession(sessionId)
  ) {
    forceStopSharedRuntimeForAgentCancellation(sessionId)
    current.localStopConfirmed = true
    await emitAuthoritativeAgentStopped(sessionId, current, ws)
    return
  }

  current.stopRequested = false
  reportAgentStopFailure(sessionId, ws, current, controlError)
}

function shouldForceStopLatchedAgent(sessionId: string): boolean {
  return agentStopRequestedSessions.has(sessionId) &&
    activeUserTurns.get(sessionId)?.replacementAfterStop !== true
}

function ensureRemoteAgentArchive(
  sessionId: string,
  task: ActiveAgentTaskState,
): Promise<boolean> {
  if (task.taskType !== 'remote_agent') return Promise.resolve(true)
  if (task.remoteArchive) return task.remoteArchive
  if (!task.remoteSessionId) {
    task.remoteArchiveError = 'Remote session id is missing'
    console.warn(`[WS] Cannot archive remote Agent ${task.taskId} for ${sessionId}: ${task.remoteArchiveError}`)
    task.remoteArchive = Promise.resolve(false)
    return task.remoteArchive
  }

  task.remoteArchiveError = undefined
  task.remoteArchive = archiveRemoteSession(task.remoteSessionId, { timeoutMs: 1_500 })
    .then(() => true)
    .catch((error) => {
      task.remoteArchiveError = error instanceof Error ? error.message : String(error)
      console.warn(
        `[WS] Failed to archive remote Agent ${task.taskId} for ${sessionId}: ${task.remoteArchiveError}`,
      )
      return false
    })
  return task.remoteArchive
}

function reportBackgroundTaskStopFailure(
  sessionId: string,
  ws: SessionConnection | undefined,
  taskId: string,
  error: unknown,
): void {
  const message = error instanceof Error ? error.message : String(error)
  console.warn(
    `[WS] Failed to stop background task ${taskId} for ${sessionId}: ${message}`,
  )
  const payload: ServerMessage = {
    type: 'background_task_stop_failed',
    taskId,
    message,
  }
  if (ws && activeSessions.get(sessionId)?.has(ws)) {
    sendMessage(ws, payload)
    return
  }
  for (const client of activeSessions.get(sessionId) ?? []) {
    sendMessage(client, payload)
  }
}

function reportAgentStopFailure(
  sessionId: string,
  _ws: SessionConnection | undefined,
  task: ActiveAgentTaskState,
  error: unknown,
): void {
  task.stopFailureMessage = error instanceof Error ? error.message : String(error)
  // Every renderer that issued a concurrent Stop has optimistic local state.
  // Broadcast Agent failures session-wide so no secondary view remains stuck
  // in Stopping while the first request owns the shared finalization attempt.
  reportBackgroundTaskStopFailure(sessionId, undefined, task.taskId, error)
}

function replayAgentStopFailures(
  ws: SessionConnection,
  sessionId: string,
): void {
  for (const task of activeAgentTasks.get(sessionId)?.values() ?? []) {
    if (!task.stopFailureMessage) continue
    sendMessage(ws, {
      type: 'background_task_stop_failed',
      taskId: task.taskId,
      message: task.stopFailureMessage,
    })
  }
}

function unrefTimer(timer: number | NodeJS.Timeout) {
  if (timer !== null && typeof timer === 'object') timer.unref?.()
}

function scheduleAgentStopFinalizationRetry(
  sessionId: string,
  task: ActiveAgentTaskState,
): void {
  if (migrationMaintenance.isActive) return
  if (!task.localStopConfirmed || task.finalizationRetryTimer !== undefined) return
  const delayMs = AGENT_STOP_FINALIZATION_RETRY_DELAYS_MS[task.finalizationRetryCount]
  if (delayMs !== undefined) {
    task.finalizationRetryCount += 1
    task.finalizationRetryTimer = setTimeout(() => {
      task.finalizationRetryTimer = undefined
      const current = activeAgentTasks.get(sessionId)?.get(task.taskId)
      if (
        current !== task ||
        !current.stopIntent ||
        !current.localStopConfirmed ||
        current.bookendPending
      ) {
        return
      }
      current.stopFailureMessage = undefined
      void migrationMaintenance.track(emitAuthoritativeAgentStopped(sessionId, current))
    }, delayMs)
    unrefTimer(task.finalizationRetryTimer)
  }
  scheduleDisconnectedSessionCleanupIfIdle(sessionId)
}

function stopLateAgentTaskIfRequested(
  sessionId: string,
  lifecycle: CliBackgroundTaskLifecycle | null,
): void {
  if (
    !lifecycle?.running ||
    !isAgentTaskType(lifecycle.taskType) ||
    !agentStopRequestedSessions.has(sessionId)
  ) {
    return
  }
  const task = activeAgentTasks.get(sessionId)?.get(lifecycle.taskId)
  // The output callback that observes a late task is not necessarily the
  // client that clicked Stop. Omit a socket so failures broadcast to every
  // connected view and each renderer can clear its optimistic Stopping state.
  if (task) void requestStopTrackedAgentTask(sessionId, task)
}

function closeLateNonAgentTaskAfterRuntimeExit(
  sessionId: string,
  lifecycle: CliBackgroundTaskLifecycle | null,
): void {
  if (
    !lifecycle?.running ||
    isAgentTaskType(lifecycle.taskType) ||
    !runtimeExitStoppedSessions.has(sessionId)
  ) {
    return
  }
  void emitStoppedForNonAgentTasksAfterRuntimeExit(sessionId)
}

function emitAuthoritativeAgentStopped(
  sessionId: string,
  task: ActiveAgentTaskState,
  ws?: SessionConnection,
): Promise<boolean> {
  const current = activeAgentTasks.get(sessionId)?.get(task.taskId)
  if (!current) return Promise.resolve(false)
  if (sessionClearInProgress.has(sessionId)) return Promise.resolve(false)
  if (current.finalization) return current.finalization
  if (current.bookendPending) return Promise.resolve(false)
  current.bookendPending = true

  const finalization = migrationMaintenance.track((async (): Promise<boolean> => {
    const remoteArchiveAttempt = current.taskType === 'remote_agent'
      ? ensureRemoteAgentArchive(sessionId, current)
      : undefined
    const stopConfirmed = remoteArchiveAttempt
      ? await remoteArchiveAttempt
      : true

    if (activeAgentTasks.get(sessionId)?.get(current.taskId) !== current) return false
    if (
      remoteArchiveAttempt &&
      current.remoteArchive !== remoteArchiveAttempt
    ) {
      current.bookendPending = false
      return false
    }

    if (!stopConfirmed) {
      current.bookendPending = false
      current.stopRequested = false
      current.remoteArchive = undefined
      reportAgentStopFailure(
        sessionId,
        ws,
        current,
        new Error(current.remoteArchiveError ?? 'Remote Agent stop could not be confirmed'),
      )
      scheduleAgentStopFinalizationRetry(sessionId, current)
      return false
    }

    if (current.taskType === 'remote_agent') {
      current.localStopConfirmed = true
    }

    const cliMsg = {
      type: 'system',
      subtype: 'task_notification',
      task_id: current.taskId,
      tool_use_id: current.toolUseId,
      task_type: current.taskType,
      ...(current.description ? { description: current.description } : {}),
      ...(current.ownerAgentId ? { owner_agent_id: current.ownerAgentId } : {}),
      status: 'stopped',
      summary: current.description
        ? `${current.description} stopped`
        : 'Background Agent stopped',
      timestamp: new Date().toISOString(),
    }

    let persisted = false
    for (let attempt = 0; attempt < AUTHORITATIVE_STOP_PERSIST_ATTEMPTS; attempt++) {
      if (
        sessionClearInProgress.has(sessionId) ||
        activeAgentTasks.get(sessionId)?.get(current.taskId) !== current
      ) {
        current.bookendPending = false
        return false
      }
      const persistence = persistCliTaskNotification(sessionId, cliMsg, {
        propagateFailure: true,
        timeoutMs: AUTHORITATIVE_STOP_PERSIST_TIMEOUT_MS,
      })
      if (!persistence) {
        persisted = true
        break
      }
      try {
        await persistence
        persisted = true
        break
      } catch {
        // The persistence cache drops rejected writes, so the next bounded
        // attempt performs a real retry rather than awaiting the same promise.
      }
    }

    if (activeAgentTasks.get(sessionId)?.get(current.taskId) !== current) return false
    if (!persisted) {
      current.bookendPending = false
      current.stopRequested = false
      reportAgentStopFailure(
        sessionId,
        ws,
        current,
        new Error('Agent stopped, but its terminal state could not be saved'),
      )
      scheduleAgentStopFinalizationRetry(sessionId, current)
      return false
    }

    current.stopFailureMessage = undefined
    markTaskAuthoritativelyStopped(sessionId, current.taskId)
    untrackCliBackgroundTask(sessionId, current.taskId)
    forwardCliMessageToSessionClients(sessionId, cliMsg)
    scheduleDisconnectedSessionCleanupIfIdle(sessionId)
    return true
  })()).catch((error): boolean => {
    if (activeAgentTasks.get(sessionId)?.get(current.taskId) !== current) return false
    current.bookendPending = false
    current.stopRequested = false
    reportAgentStopFailure(sessionId, ws, current, error)
    scheduleAgentStopFinalizationRetry(sessionId, current)
    return false
  })

  current.finalization = finalization
  void finalization.then(() => {
    if (current.finalization === finalization) current.finalization = undefined
  })
  return finalization
}

function resumeAgentFinalizationAfterFailedClear(
  sessionId: string,
  tasks: ActiveAgentTaskState[],
): void {
  const pendingFinalizations = tasks.flatMap((task) =>
    task.finalization ? [task.finalization] : [])
  void migrationMaintenance.track(Promise.allSettled(pendingFinalizations).then(() => {
    for (const task of tasks) {
      const current = activeAgentTasks.get(sessionId)?.get(task.taskId)
      if (current !== task) continue
      clearAgentStopFinalizationRetry(current)
      current.stopIntent = true
      current.stopRequested = true
      current.localStopConfirmed = true
      current.bookendPending = false
      current.stopFailureMessage = undefined
      void emitAuthoritativeAgentStopped(sessionId, current)
    }
  }))
}

function emitAuthoritativeStoppedForActiveAgents(sessionId: string): Promise<boolean[]> {
  const tasks = [...(activeAgentTasks.get(sessionId)?.values() ?? [])]
  return Promise.all(tasks.map((task) => {
    task.stopIntent = true
    task.stopRequested = true
    task.localStopConfirmed = true
    return emitAuthoritativeAgentStopped(sessionId, task)
  }))
}

function emitAuthoritativeNonAgentStopped(
  sessionId: string,
  task: ActiveNonAgentTaskState,
): Promise<boolean> {
  if (activeNonAgentTasks.get(sessionId)?.get(task.taskId) !== task ||
    sessionClearInProgress.has(sessionId)) return Promise.resolve(false)
  if (task.finalization) return task.finalization
  clearAgentStopFinalizationRetry(task)
  task.localStopConfirmed = true
  task.terminalStatus ??= 'stopped'
  const status = task.terminalStatus
  const cliMsg = {
    type: 'system',
    subtype: 'task_notification',
    task_id: task.taskId,
    tool_use_id: task.toolUseId,
    ...(task.taskType ? { task_type: task.taskType } : {}),
    ...(task.description ? { description: task.description } : {}),
    ...(task.ownerAgentId ? { owner_agent_id: task.ownerAgentId } : {}),
    status,
    ...(task.terminalMessage
      ? { message: task.terminalSummary ?? `${task.description ?? 'Background task'} ${status}` }
      : {}),
    summary: task.terminalSummary ?? `${task.description ?? 'Background task'} ${status}`,
    timestamp: new Date().toISOString(),
  }
  const finalization = migrationMaintenance.track((async () => {
    for (let attempt = 0; attempt < AUTHORITATIVE_STOP_PERSIST_ATTEMPTS; attempt++) {
      if (activeNonAgentTasks.get(sessionId)?.get(task.taskId) !== task ||
        sessionClearInProgress.has(sessionId)) return false
      try {
        await (persistCliTaskNotification(sessionId, cliMsg, {
          propagateFailure: true,
          timeoutMs: AUTHORITATIVE_STOP_PERSIST_TIMEOUT_MS,
        }) ?? Promise.resolve())
        if (activeNonAgentTasks.get(sessionId)?.get(task.taskId) !== task ||
          sessionClearInProgress.has(sessionId)) return false
        task.stopFailureMessage = undefined
        markTaskAuthoritativelyStopped(sessionId, task.taskId)
        untrackCliBackgroundTask(sessionId, task.taskId)
        forwardCliMessageToSessionClients(sessionId, cliMsg)
        scheduleDisconnectedSessionCleanupIfIdle(sessionId)
        return true
      } catch {
        // A rejected write is evicted from the cache so each attempt retries it.
      }
    }
    if (activeNonAgentTasks.get(sessionId)?.get(task.taskId) !== task ||
      sessionClearInProgress.has(sessionId)) return false
    task.stopFailureMessage = 'Background task ended, but its terminal state could not be saved'
    sendToSession(sessionId, {
      type: 'background_task_stop_failed',
      taskId: task.taskId,
      message: task.stopFailureMessage,
    })
    const retryCount = task.finalizationRetryCount ?? 0
    const delay = AGENT_STOP_FINALIZATION_RETRY_DELAYS_MS[retryCount]
    if (delay !== undefined && !migrationMaintenance.isActive) {
      task.finalizationRetryCount = retryCount + 1
      task.finalizationRetryTimer = setTimeout(() => {
        task.finalizationRetryTimer = undefined
        if (!migrationMaintenance.isActive) void emitAuthoritativeNonAgentStopped(sessionId, task)
      }, delay)
      unrefTimer(task.finalizationRetryTimer)
    }
    scheduleDisconnectedSessionCleanupIfIdle(sessionId)
    return false
  })())
  task.finalization = finalization
  void finalization.then(() => {
    if (task.finalization === finalization) task.finalization = undefined
  })
  return finalization
}

function emitStoppedForNonAgentTasksAfterRuntimeExit(
  sessionId: string,
  status: 'stopped' | 'failed' = 'failed',
): Promise<void[]> {
  if (status === 'failed') runtimeExitFailedSessions.add(sessionId)
  const tasks = [...(activeNonAgentTasks.get(sessionId)?.values() ?? [])]
  return Promise.all(tasks.map(async (task) => {
    if (!task.localStopConfirmed || !task.terminalStatus) {
      task.terminalStatus = status
      task.terminalSummary = status === 'failed'
        ? `${task.description ?? task.taskId}: runtime connection lost; task completion could not be confirmed`
        : `${task.description ?? task.taskId} stopped because the runtime exited`
    }
    task.localStopConfirmed = true
    await emitAuthoritativeNonAgentStopped(sessionId, task)
  }))
}

async function stopAgentsForSessionClear(
  sessionId: string,
  tasks: ActiveAgentTaskState[],
): Promise<boolean[]> {
  return Promise.all(tasks.map(async (task) => {
    if (task.taskType === 'local_agent') return true
    if (!task.remoteSessionId) {
      console.warn(
        `[WS] Cannot archive remote Agent ${task.taskId} for ${sessionId}: Remote session id is missing`,
      )
      return false
    }

    for (let attempt = 0; attempt <= AGENT_STOP_FINALIZATION_RETRY_DELAYS_MS.length; attempt++) {
      const archived = await ensureRemoteAgentArchive(sessionId, task)
      if (archived) return true

      task.remoteArchive = undefined
      const retryDelayMs = AGENT_STOP_FINALIZATION_RETRY_DELAYS_MS[attempt]
      if (retryDelayMs === undefined) break
      await new Promise<void>((resolve) => setTimeout(resolve, retryDelayMs))
    }
    return false
  }))
}

function closeStoppedAgentsAfterRuntimeExit(sessionId: string, cliMsg: any): void {
  if (
    cliMsg?.type === 'result' &&
    cliMsg.is_error &&
    !conversationService.hasSession(sessionId)
  ) {
    // A vanished runtime cannot deliver further task results. Record failed
    // shell outcomes instead of claiming their process termination was confirmed;
    // even without a user Stop, reconnects must not rehydrate ghost Running tasks.
    runtimeExitStoppedSessions.add(sessionId)
    runtimeExitFailedSessions.add(sessionId)
    void emitAuthoritativeStoppedForActiveAgents(sessionId)
    void emitStoppedForNonAgentTasksAfterRuntimeExit(sessionId, 'failed')
  }
}

type TitleGenerationPhase = 'user-message' | 'turn-complete'

const TITLE_STATE_HISTORY_RETRY_DELAYS_MS = [10, 40]

async function readTitleStateMetadata(
  sessionId: string,
): Promise<{ hasCustomTitle: boolean; hasExistingTranscript: boolean }> {
  for (let attempt = 0; ; attempt++) {
    try {
      const hasCustomTitle = !!(await sessionService.getCustomTitle(sessionId))
      const launchInfo = hasCustomTitle
        ? null
        : await sessionService.getSessionLaunchInfo(sessionId)
      return {
        hasCustomTitle,
        hasExistingTranscript: (launchInfo?.transcriptMessageCount ?? 0) > 0,
      }
    } catch (error) {
      if (!(error instanceof ApiError && error.code === 'HISTORY_CHANGED')) throw error
      const delayMs = TITLE_STATE_HISTORY_RETRY_DELAYS_MS[attempt]
      if (delayMs === undefined) {
        console.info(`[Title] ${sessionId} transcript kept changing; continuing without title metadata`)
        return { hasCustomTitle: false, hasExistingTranscript: false }
      }
      await new Promise(resolve => setTimeout(resolve, delayMs))
    }
  }
}

function triggerTitleGeneration(
  ws: SessionConnection,
  sessionId: string,
  phase: TitleGenerationPhase,
  completedTurnCount?: number,
): void | Promise<void> {
  const state = sessionTitleState.get(sessionId)
  if (!state || state.hasCustomTitle || state.hasExistingTranscript) return
  if (migrationMaintenance.isActive) return
  // Titles summarize cumulative input. Once it includes a private turn, later
  // refreshes must remain in memory even if retention is enabled again.
  state.persistTitleSource &&= sessionService.shouldPersistSession()
  const persist = state.persistTitleSource
  const current = () => sessionTitleState.get(sessionId) === state && !sessionRewinds.has(sessionId)
  const publish = async (title: string) => {
    if (!current()) return
    const save = saveAiTitle(sessionId, title, persist && state.persistTitleSource)
    state.pendingSaves.add(save)
    try {
      const saved = await save
      if (!current()) return
      if (saved) sendSessionTitleUpdated(ws, sessionId, title)
      else state.hasCustomTitle = true
    } finally {
      state.pendingSaves.delete(save)
    }
  }

  const count = phase === 'turn-complete'
    ? completedTurnCount ?? state.userMessageCount
    : state.userMessageCount

  if (phase === 'user-message') {
    if (count !== 1) return
    const key = 'placeholder:1'
    if (state.startedGenerationKeys.has(key)) return
    state.startedGenerationKeys.add(key)

    return migrationMaintenance.track((async () => {
      try {
        const text = state.firstUserMessage
        const placeholder = deriveTitle(text)
        if (placeholder) await publish(placeholder)
      } catch (err) {
        console.error(`[Title] Failed to derive title for ${sessionId}:`, err)
      }
    })())
  }

  // Generate polished titles after assistant output completes on turn 1 and 3.
  if (count !== 1 && count !== 3) return
  const key = `complete:${count}`
  if (state.startedGenerationKeys.has(key)) return
  state.startedGenerationKeys.add(key)

  const text = buildConversationTitleInput(state.completedTurns)
  const runtimeProviderId = runtimeOverrides.get(sessionId)?.providerId
  const generationSeq = ++state.generationSeq

  void migrationMaintenance.track((async () => {
    try {
      const responseLanguage = await getResponseLanguageSetting()
      if (!current() || generationSeq !== state.generationSeq) return
      const titleLanguagePreference = resolveTitleLanguagePreference(
        state.firstUserMessage,
        responseLanguage,
      )
      const aiTitle = await generateTitle(
        text,
        runtimeProviderId,
        titleLanguagePreference,
        sessionId,
      )
      if (aiTitle && generationSeq === state.generationSeq) await publish(aiTitle)
    } catch (err) {
      console.error(`[Title] Failed to generate title for ${sessionId}:`, err)
    }
  })())
}

async function getResponseLanguageSetting(): Promise<string | undefined> {
  const userSettings = await settingsService.getUserSettings().catch(() => undefined)
  return typeof userSettings?.language === 'string'
    ? userSettings.language
    : undefined
}

function sendSessionTitleUpdated(
  fallbackWs: SessionConnection,
  sessionId: string,
  title: string,
): void {
  const payload: ServerMessage = { type: 'session_title_updated', sessionId, title }
  const clients = activeSessions.get(sessionId)
  if (!clients?.size) {
    sendMessage(fallbackWs, payload)
    return
  }
  for (const client of clients) {
    sendMessage(client, payload)
  }
}

function bindTitleSessionOutput(
  ws: SessionConnection,
  sessionId: string,
  activeTurn: ActiveUserTurnState,
  shouldProcess: () => boolean,
): () => void {
  const callback = (cliMsg: any) => {
    const runtimeExit = isRuntimeExitResult(sessionId, cliMsg)
    const interruptedResult = !runtimeExit && consumeInterruptedTurnResult(sessionId, cliMsg)
    acknowledgeActiveTurnReplay(sessionId, cliMsg)
    if (belongsToEarlierInput(sessionId, activeTurn, cliMsg) &&
      !(interruptedResult && activeTurn.cancelled && activeTurn.collaborationAck)) return
    if (
      activeUserTurns.get(sessionId) !== activeTurn ||
      activeTurn.cancelled
    ) {
      if (cliMsg?.type === 'result') {
        const stillOwnsTurn = activeUserTurns.get(sessionId) === activeTurn
        if (
          !stillOwnsTurn ||
          !interruptedResult ||
          !pendingInterruptedTurnResults.has(sessionId)
        ) {
          conversationService.removeOutputCallback(sessionId, callback)
        }
      }
      return
    }
    if (!runtimeExit && (activeTurn.replacementAfterStop || interruptedResult)) return
    if (!shouldProcess() && !(cliMsg?.type === 'result' && cliMsg?.is_error)) {
      return
    }

    appendAssistantTextForTitle(sessionId, cliMsg)

    if (cliMsg?.type === 'result') {
      conversationService.removeOutputCallback(sessionId, callback)
      const completedTurnCount = completeActiveTitleTurn(sessionId)
      if (!cliMsg.is_error) {
        triggerTitleGeneration(ws, sessionId, 'turn-complete', completedTurnCount ?? undefined)
      }
    }
  }

  conversationService.onOutput(sessionId, callback)
  return () => conversationService.removeOutputCallback(sessionId, callback)
}

function appendAssistantTextForTitle(sessionId: string, cliMsg: any): void {
  const state = sessionTitleState.get(sessionId)
  const activeTurn = state?.activeTurn
  if (!state || !activeTurn) return
  state.persistTitleSource &&= sessionService.shouldPersistSession()

  const streamText = extractAssistantStreamTextForTitle(cliMsg)
  if (streamText) {
    activeTurn.assistantText = `${activeTurn.assistantText ?? ''}${streamText}`
    return
  }

  const assistantText = extractAssistantMessageTextForTitle(cliMsg)
  if (assistantText) {
    activeTurn.assistantText = activeTurn.assistantText
      ? `${activeTurn.assistantText}\n${assistantText}`
      : assistantText
    return
  }

  if (
    cliMsg?.type === 'result' &&
    !cliMsg.is_error &&
    !activeTurn.assistantText &&
    typeof cliMsg.result === 'string'
  ) {
    activeTurn.assistantText = cliMsg.result
  }
}

function completeActiveTitleTurn(sessionId: string): number | null {
  const state = sessionTitleState.get(sessionId)
  const activeTurn = state?.activeTurn
  if (!state || !activeTurn) return null

  state.completedTurns.push({
    userText: activeTurn.userText,
    assistantText: activeTurn.assistantText?.trim(),
  })
  state.activeTurn = undefined
  return activeTurn.count
}

function discardActiveTitleTurn(sessionId: string, count: number | null): void {
  if (count === null) return
  const state = sessionTitleState.get(sessionId)
  if (state?.activeTurn?.count === count) {
    state.activeTurn = undefined
  }
}

const sessionStreamStates = new Map<string, SessionStreamState>()

function getStreamState(sessionId: string): SessionStreamState {
  let state = sessionStreamStates.get(sessionId)
  if (!state) {
    state = {
      streamedAssistantMessageIds: new Set(),
      unidentifiedStreamScopes: new Set(),
      activeMessageIdsByScope: new Map(),
      activeBlockScopesByIndex: new Map(),
      activeBlockTypes: new Map(),
      activeToolBlocks: new Map(),
      pendingLocalCommand: undefined,
      pendingToolBlocks: new Map(),
      toolParentUseIds: new Map(),
      lastApiError: undefined,
    }
    sessionStreamStates.set(sessionId, state)
  }
  return state
}

function isAgentRunStreamMessage(
  message: ServerMessage,
): message is AgentRunStreamMessage {
  return message.type === 'content_start' ||
    message.type === 'content_delta' ||
    message.type === 'tool_use_complete' ||
    message.type === 'tool_result' ||
    message.type === 'thinking' ||
    message.type === 'status' ||
    message.type === 'api_retry' ||
    message.type === 'streaming_fallback' ||
    message.type === 'error'
}

function translateAgentRunMessage(
  cliMsg: any,
  sessionId: string,
): ServerMessage[] {
  const runAgentId = typeof cliMsg.run_agent_id === 'string'
    ? cliMsg.run_agent_id.trim()
    : ''
  const streamId = typeof cliMsg.stream_id === 'string'
    ? cliMsg.stream_id.trim()
    : ''
  const targetAgentId = typeof cliMsg.target_agent_id === 'string'
    ? cliMsg.target_agent_id.trim()
    : ''
  const targetAgentScopeId = typeof cliMsg.target_agent_scope_id === 'string'
    ? cliMsg.target_agent_scope_id.trim()
    : ''
  if (!runAgentId || !streamId || !targetAgentId) return []

  const route = {
    runAgentId,
    streamId,
    targetAgentId,
    ...(targetAgentScopeId ? { targetAgentScopeId } : {}),
  }
  const streamSessionId = `${sessionId}\u0000agent-run:${streamId}`

  if (cliMsg.event_kind === 'complete') {
    sessionStreamStates.delete(streamSessionId)
    return [{
      type: 'agent_run_event',
      ...route,
      event: { type: 'status', state: 'idle' },
    }]
  }
  if (cliMsg.event_kind === 'cancelled') {
    sessionStreamStates.delete(streamSessionId)
    return [
      {
        type: 'agent_run_event',
        ...route,
        event: { type: 'streaming_fallback', cause: 'stream_retry' },
      },
      {
        type: 'agent_run_event',
        ...route,
        event: { type: 'status', state: 'idle' },
      },
    ]
  }
  if (cliMsg.event_kind === 'error') {
    sessionStreamStates.delete(streamSessionId)
    return [{
      type: 'agent_run_event',
      ...route,
      event: {
        type: 'error',
        message: typeof cliMsg.error === 'string' ? cliMsg.error : 'Agent run failed',
        code: 'AGENT_RUN_ERROR',
      },
    }]
  }
  if (cliMsg.event_kind !== 'message' || !cliMsg.message) return []

  return translateCliMessage(cliMsg.message, streamSessionId)
    .filter(isAgentRunStreamMessage)
    .map(event => ({ type: 'agent_run_event', ...route, event }))
}

function cleanupStreamState(sessionId: string) {
  sessionStreamStates.delete(sessionId)
  const agentPrefix = `${sessionId}\u0000agent-run:`
  for (const key of sessionStreamStates.keys()) {
    if (key.startsWith(agentPrefix)) sessionStreamStates.delete(key)
  }
}

function cleanupSessionRuntimeState(
  sessionId: string,
  options?: { preserveRetryableAgentStops?: boolean },
) {
  retireRuntimeClients(activeSessions.get(sessionId))
  legacyAccountWrites.delete(sessionId)
  mobileActivityClock.delete(sessionId)
  cancelSessionDisconnectWatcher(sessionId)
  startupDeferredDisconnectCleanups.delete(sessionId)
  clearBackgroundTaskDisconnectCeiling(sessionId)
  clearSessionTurnObserver(sessionId)
  clearAgentRuntimeState(sessionId, {
    preserveRetryableStops: options?.preserveRetryableAgentStops,
  })
  cleanupStreamState(sessionId)
  engineOutputs.delete(sessionId)
  deferredAntigravity.delete(sessionId)
  sessionSlashCommands.delete(sessionId)
  sessionTitleState.delete(sessionId)
  runtimeOverrides.delete(sessionId)
  cliRuntimeOverrides.delete(sessionId)
  deferredCliRuntimeRestarts.delete(sessionId)
  rejectedCliRuntimeConfigs.delete(sessionId)
  strictCollaborationRuntimeSessions.delete(sessionId)
  rejectedRuntimeConfigs.delete(sessionId)
  activeUserTurns.get(sessionId)?.localController?.abort()
  activeUserTurns.delete(sessionId)
  forgetRuntimeInput(sessionId)
  activeCliRuns.delete(sessionId)
  cliRunsAwaitingBackgroundTasks.delete(sessionId)
  sessionStopRequested.delete(sessionId)
  pendingInterruptedTurnResults.delete(sessionId)
  terminalSessionChatStates.delete(sessionId)
  legacyQueuedSessionChats.delete(sessionId)
  interruptedSessionChats.delete(sessionId)
  deferredRuntimeRestarts.delete(sessionId)
  deferredPermissionModes.delete(sessionId)
  runtimeTransitionPromises.delete(sessionId)
  cancelPlanApprovals(sessionId)
  approvalTransitions.delete(sessionId)
  sessionStartupPromises.delete(sessionId)
  runtimeOperations.delete(sessionId)
  lastResolvedStartupWorkDirs.delete(sessionId)
  taskNotificationPersistence.delete(sessionId)
  clearPrewarmState(sessionId)
}

function clearPrewarmState(sessionId: string) {
  prewarmPendingSessions.delete(sessionId)
  prewarmedSessions.delete(sessionId)
  const timer = prewarmIdleTimers.get(sessionId)
  if (timer) {
    clearTimeout(timer)
    prewarmIdleTimers.delete(sessionId)
  }
}

function markPrewarmed(sessionId: string) {
  if (migrationMaintenance.isActive) return
  prewarmedSessions.add(sessionId)
  const timeoutMs = getPrewarmIdleTimeoutMs()
  if (timeoutMs === 0) return

  const existingTimer = prewarmIdleTimers.get(sessionId)
  if (existingTimer) clearTimeout(existingTimer)

  const timer = setTimeout(() => {
    prewarmIdleTimers.delete(sessionId)
    if (!prewarmedSessions.has(sessionId)) return
    const turnActive = hasPendingOrActiveUserTurn(sessionId)
    const hasClients = hasActiveClients(sessionId)
    // Safety guard: never kill a session that has a registered user turn or
    // connected clients. The turn-registered check (not messageSent) covers the
    // CLI-startup window, so a turn racing through startup is protected even if
    // the client has briefly disconnected. The prewarm idle timer is only meant
    // to reclaim truly idle prewarmed sessions — not to interrupt a conversation.
    if (turnActive) {
      prewarmedSessions.delete(sessionId)
      return
    }
    // Disconnect cleanup takes over when the last observing client leaves.
    if (hasClients) return
    console.log(`[WS] Prewarmed session ${sessionId} idle for ${timeoutMs}ms, stopping CLI subprocess`)
    conversationService.stopSession(sessionId)
    prewarmedSessions.delete(sessionId)
  }, timeoutMs)
  prewarmIdleTimers.set(sessionId, timer)
}

function cacheSessionInitMetadata(sessionId: string, cliMsg: any) {
  if (cliMsg?.type !== 'system' || cliMsg.subtype !== 'init') return
  if (typeof cliMsg.cwd === 'string' && cliMsg.cwd.trim()) {
    const unchangedPrewarm = (prewarmPendingSessions.has(sessionId) || prewarmedSessions.has(sessionId)) &&
      conversationService.getSessionWorkDir(sessionId) === cliMsg.cwd
    conversationService.updateSessionWorkDir(sessionId, cliMsg.cwd)
    if (!unchangedPrewarm) {
      void migrationMaintenance.track((async () => {
        await sessionService.appendSessionMetadata(sessionId, {
          workDir: cliMsg.cwd,
        })
        await sessionService.deletePlaceholderSessionFiles(sessionId, cliMsg.cwd)
      })())
    }
  }
  if (cliMsg.slash_commands && Array.isArray(cliMsg.slash_commands)) {
    updateSessionSlashCommands(sessionId, cliMsg.slash_commands, { notifyClient: false })
  }
}

function isDuplicateOfLastApiError(
  lastApiError: SessionStreamState['lastApiError'],
  resultMessage: string,
): boolean {
  if (!lastApiError?.message) return false
  if (resultMessage === lastApiError.message) return true
  return (
    resultMessage.includes(lastApiError.message) &&
    /CLI (?:process exited unexpectedly|exited during startup)/i.test(resultMessage)
  )
}

function allowSideChatConnection(ws: SessionConnection) {
  if (!isSideChatId(ws.data.sessionId)) return true
  const side = getSideChat(ws.data.sessionId)
  return side && !side.closed && (!side.runtime || ws.data.localRuntimeControl)
}

async function resolveSessionWorkDir(sessionId: string): Promise<string> {
  if (isSideChatId(sessionId)) {
    const side = getSideChat(sessionId)
    if (!side || side.runtime) throw ApiError.conflict('CLI side chat unavailable')
    await verifySideChatRoots(side)
    return side.launchInfo.workDir
  }
  const unavailable = () => new ConversationStartupError(
    'The session project is unavailable. Check the project and try again.', 'WORKDIR_INVALID', true,
  )
  const workDir = await sessionService.getSessionWorkDir(sessionId).catch(() => { throw unavailable() })
  if (workDir) return workDir
  if (isMobileSidecar()) throw new ConversationStartupError('Mobile session project is unavailable', 'WORKDIR_INVALID')
  // Legacy named channels never had transcripts. Product UUIDs must still
  // resolve their own project after a restart, including prewarm and controls.
  if (!sessionService.isValidSessionId(sessionId)) return os.homedir()
  if (sessionService.hasSessionLifetime(sessionId) ||
      await sessionService.hasSessionStrict(sessionId).catch(() => true)) throw unavailable()
  throw new ConversationStartupError('This session is no longer available. Open a new session.', 'SESSION_DELETED')
}

async function ensureCliSessionStarted(
  ws: SessionConnection,
  sessionId: string,
  reason: CliStartupReason,
  sideStartup?: SideChatStartup,
): Promise<void> {
  const turn = activeUserTurns.get(sessionId)
  // Wait before registering startup; a transition may itself await an existing
  // startup. Registering a startup that waits on that transition would deadlock.
  while (runtimeTransitionPromises.has(sessionId)) {
    await runtimeTransitionPromises.get(sessionId)
  }

  const pendingStartup = sessionStartupPromises.get(sessionId)
  if (pendingStartup) {
    const skipped = await pendingStartup
    if (!skipped) return
    // A skipped startup does not authorize a stopped or superseded waiter.
    if (reason !== 'prewarm_session') {
      if (!turn || turn.cancelled || activeUserTurns.get(sessionId) !== turn) return
    } else if (!prewarmPendingSessions.has(sessionId)) return
    if (skipped.stoppedInput) {
      if (!sideStartup?.input || sideStartup.input === skipped.stoppedInput || turn?.sendStarted || turn?.messageSent) {
        throw skipped.error
      }
      sideStartup.assertCurrent()
    }
    return ensureCliSessionStarted(ws, sessionId, reason, sideStartup)
  }

  if (conversationService.hasSession(sessionId)) return

  const startupRuntimeVersion = runtimeOverrideVersions.get(sessionId) ?? 0
  sessionStartupRuntimeVersions.set(sessionId, startupRuntimeVersion)

  const start = (async () => {
    sideStartup?.assertCurrent()
    const workDir = await resolveSessionWorkDir(sessionId)
    lastResolvedStartupWorkDirs.set(sessionId, workDir)
    const runtimeSettings = await getRuntimeSettings(sessionId)
    const prewarm = reason === 'prewarm_session'
    const startupSettings = reason !== 'user_message' || hasStoppedTurnBoundary(sessionId) || interruptedSessionChats.has(sessionId)
      ? { ...runtimeSettings, resumeInterruptedTurn: false, ...(prewarm && { prewarm }) }
      : runtimeSettings
    const sdkUrl = buildSdkWebSocketUrl(ws, sessionId)
    await sendRepositoryStartupStatus(ws, sessionId, reason)
    sideStartup?.assertCurrent()
    console.log(`[WS] Starting CLI for ${sessionId} due to ${reason}`)
    await conversationService.startSession(sessionId, workDir, sdkUrl, startupSettings)
    bindSessionTurnObserver(sessionId)
    runtimeExitStoppedSessions.delete(sessionId)
    runtimeExitFailedSessions.delete(sessionId)
  })()
  const startup: SessionStartup = sideStartup ? start.catch(error => {
    // The input signal is cancelled only while still owned by preparation.
    // After a spawn attempt, even an uncertain outcome belongs to all waiters.
    if (sideStartup.input?.aborted && turn?.cancelled && !turn.sendStarted && !turn.messageSent) {
      return { skipped: true as const, stoppedInput: sideStartup.input, error }
    }
    throw error
  }) : start

  sessionStartupPromises.set(sessionId, startup)
  try {
    const skipped = await startup
    if (skipped && 'error' in skipped) throw skipped.error
    // Retire this instance before exposing an idle slot to any other waiter.
    if (reason === 'user_message' && turn?.cancelled && sessionStartupPromises.get(sessionId) === startup) {
      stopRuntimeStartedByCancelledAdmission(sessionId, turn)
    }
  } finally {
    if (sessionStartupPromises.get(sessionId) === startup) {
      sessionStartupPromises.delete(sessionId)
      sessionStartupRuntimeVersions.delete(sessionId)
    }
  }
}

export async function ensureCliSessionStartedForControl(
  sessionId: string,
  requestUrl: URL,
  startIfPending?: (start: () => Promise<void>) => Promise<void>,
): Promise<void> {
  sessionService.claimPlaceholder(sessionId)
  while (true) {
    while (runtimeTransitionPromises.has(sessionId)) {
      await runtimeTransitionPromises.get(sessionId)
    }
    const pendingStartup = sessionStartupPromises.get(sessionId)
    if (!pendingStartup) break
    const skipped = await pendingStartup
    if (!skipped) return
    if (skipped.stoppedInput) throw skipped.error
  }

  if (conversationService.hasSession(sessionId)) return

  const startupRuntimeVersion = runtimeOverrideVersions.get(sessionId) ?? 0
  sessionStartupRuntimeVersions.set(sessionId, startupRuntimeVersion)

  const startup = (async (): SessionStartup => {
    const workDir = await resolveSessionWorkDir(sessionId)
    lastResolvedStartupWorkDirs.set(sessionId, workDir)
    const runtimeSettings = await getRuntimeSettings(sessionId)
    // A control request can arrive through the paired-phone listener, whose
    // host the CLI cannot connect back to (/sdk needs a local, unpaired
    // socket). A client watching this session already knows the local endpoint.
    const watcher = activeSessions.get(sessionId)?.values().next().value as SessionConnection | undefined
    let sdkUrl: URL
    if (watcher) {
      sdkUrl = new URL(buildSdkWebSocketUrl(watcher, sessionId))
    } else {
      const protocol = requestUrl.protocol === 'https:' ? 'wss:' : 'ws:'
      const authority = requestUrl.hostname === '0.0.0.0'
        ? `127.0.0.1${requestUrl.port ? `:${requestUrl.port}` : ''}`
        : requestUrl.host
      sdkUrl = new URL(
        `${protocol}//${authority}/sdk/${encodeURIComponent(sessionId)}`,
      )
      sdkUrl.searchParams.set('token', crypto.randomUUID())
    }

    let invoked = false
    const start = () => {
      invoked = true
      console.log(`[WS] Starting CLI for ${sessionId} due to agent_message`)
      return conversationService.startSession(
        sessionId,
        workDir,
        sdkUrl.toString(),
        { ...runtimeSettings, resumeInterruptedTurn: false },
      )
    }
    if (startIfPending) {
      try {
        await startIfPending(start)
      } catch (error) {
        // Once invoked, a failed or uncertain start belongs to all waiters.
        if (invoked) throw error
        return { skipped: true, error }
      }
      if (!invoked) return { skipped: true }
    } else {
      await start()
    }
    bindSessionTurnObserver(sessionId)
    runtimeExitStoppedSessions.delete(sessionId)
    runtimeExitFailedSessions.delete(sessionId)
  })()

  sessionStartupPromises.set(sessionId, startup)
  try {
    const skipped = await startup
    if (skipped && 'error' in skipped) throw skipped.error
  } finally {
    if (sessionStartupPromises.get(sessionId) === startup) {
      sessionStartupPromises.delete(sessionId)
      sessionStartupRuntimeVersions.delete(sessionId)
    }
  }
}

export function translateCliMessage(cliMsg: any, sessionId: string): ServerMessage[] {
  if (isAgentRunMessageFrame(cliMsg)) {
    return translateAgentRunMessage(cliMsg, sessionId)
  }
  const streamState = getStreamState(sessionId)
  switch (cliMsg.type) {
    case 'assistant': {
      if (cliMsg.error || cliMsg.isApiErrorMessage) {
        // If the user requested stop, suppress API errors caused by the
        // stream being interrupted (e.g. "Stream ended without receiving
        // any events"). The result message handler also checks this flag,
        // but the assistant error arrives first and would leak to the UI.
        if (sessionStopRequested.has(sessionId)) {
          return []
        }
        const message = extractAssistantText(cliMsg) || cliMsg.error || 'Unknown API error'
        const fallbackCode = typeof cliMsg.error === 'string' ? cliMsg.error : 'API_ERROR'
        const code = classifyRuntimeErrorCode(message, fallbackCode)
        streamState.lastApiError = { message, code }
        return [{
          type: 'error',
          message,
          code,
          ...(typeof cliMsg.businessErrorCode === 'string'
            ? { businessErrorCode: cliMsg.businessErrorCode }
            : {}),
        }]
      }

      // Raw stream events and the buffered assistant carry the same message ID.
      // Deduplicate that exact API message rather than the whole session or
      // parent Agent lifetime, where unrelated subagent progress can interleave.
      if (cliMsg.message?.content && Array.isArray(cliMsg.message.content)) {
        const messages: ServerMessage[] = []
        const parentToolUseId = cliParentToolUseId(cliMsg)
        const streamScope = cliStreamScope(cliMsg)
        // Only the assistant envelope names a transcript entry. Each raw
        // stream_event has its own UUID and an API id can span several blocks.
        const toolSource = cliMsg.sourceToolAssistantUUID
        const transcriptId = typeof toolSource === 'string' && toolSource.trim() ? toolSource : cliMsg.uuid
        const issuer = typeof transcriptId === 'string' && transcriptId.trim()
          ? { messageUuid: transcriptId }
          : undefined
        const messageId = typeof cliMsg.message.id === 'string'
          ? cliMsg.message.id
          : undefined
        const receivedMatchingStream = messageId
          ? streamState.streamedAssistantMessageIds.has(messageId)
          : streamState.unidentifiedStreamScopes.delete(streamScope)
        if (messageId) streamState.unidentifiedStreamScopes.delete(streamScope)
        if (
          messageId &&
          streamState.activeMessageIdsByScope.get(streamScope) === messageId
        ) {
          streamState.activeMessageIdsByScope.delete(streamScope)
        }

        for (const block of cliMsg.message.content) {
          if (receivedMatchingStream) {
            // Stream events handled most blocks — but any tool_use whose
            // input JSON failed to parse in content_block_stop was deferred.
            // Emit those now with the complete input from the assistant message.
            const pendingKey = block.type === 'tool_use'
              ? pendingToolBlockKey(parentToolUseId, JSON.stringify([messageId, block.id]))
              : undefined
            if (pendingKey && streamState.pendingToolBlocks.has(pendingKey)) {
              const pending = streamState.pendingToolBlocks.get(pendingKey)!
              streamState.pendingToolBlocks.delete(pendingKey)
              rememberToolParentUseId(streamState, block.id, pending.parentToolUseId)
              messages.push({
                type: 'tool_use_complete',
                ...issuer,
                toolName: pending.toolName || block.name,
                toolUseId: scopedToolUseId(pending.parentToolUseId, block.id),
                ...(pending.parentToolUseId ? { originalToolUseId: block.id } : {}),
                input: block.input,
                parentToolUseId: pending.parentToolUseId,
              })
            } else if (issuer && block.type === 'tool_use' && block.id) {
              // The parsed input was already delivered at block stop. Bind
              // its transcript address without replaying a tool completion.
              messages.push({
                type: 'content_delta',
                toolUseId: scopedToolUseId(parentToolUseId, block.id),
                ...issuer,
              })
            }
          } else if (block.type === 'tool_use') {
            rememberToolParentUseId(streamState, block.id, parentToolUseId)
            messages.push({
              type: 'tool_use_complete',
              ...issuer,
              toolName: block.name,
              toolUseId: scopedToolUseId(parentToolUseId, block.id),
              ...(parentToolUseId ? { originalToolUseId: block.id } : {}),
              input: block.input,
              parentToolUseId,
            })
          } else if (!parentToolUseId && block.type === 'thinking' && block.thinking) {
            messages.push({ type: 'thinking', text: block.thinking, complete: true })
          } else if (!parentToolUseId && block.type === 'text' && block.text) {
            messages.push({ type: 'content_start', blockType: 'text' })
            messages.push({ type: 'content_delta', text: block.text })
          }
        }

        return messages
      }
      return []
    }

    case 'user': {
      // Bug #1: 处理 tool_result 消息
      // CLI 发送 type:'user' 消息，其中 content 包含 tool_result 块
      const messages: ServerMessage[] = []

      if (isCompactSummaryMessageContent(cliMsg.message?.content)) {
        messages.push({
          type: 'system_notification',
          subtype: 'compact_summary',
          message: cliMsg.message.content,
          data: {
            isSynthetic: cliMsg.isSynthetic,
          },
        })
      }

      const localCommandOutput = extractLocalCommandOutput(
        cliMsg.message?.content,
      )
      if (localCommandOutput) {
        const pendingLocalCommand = streamState.pendingLocalCommand
        streamState.pendingLocalCommand = undefined
        if (!isCompactLocalCommandOutput(localCommandOutput)) {
          const goalEvent = extractGoalEvent(
            localCommandOutput,
            pendingLocalCommand,
          )
          if (goalEvent) {
            messages.push({
              type: 'system_notification',
              subtype: 'goal_event',
              message: goalEvent.message,
              data: goalEvent,
            })
          } else {
            messages.push({ type: 'content_start', blockType: 'text' })
            messages.push({ type: 'content_delta', text: localCommandOutput })
          }
        }
      }

      if (cliMsg.message?.content && Array.isArray(cliMsg.message.content)) {
        for (const block of cliMsg.message.content) {
          if (block.type === 'tool_result') {
            const directParentToolUseId = cliParentToolUseId(cliMsg)
            const parentToolUseId = directParentToolUseId ??
              consumeToolParentUseId(streamState, block.tool_use_id)
            forgetToolParentUseId(
              streamState,
              block.tool_use_id,
              directParentToolUseId,
            )
            messages.push({
              type: 'tool_result',
              toolUseId: scopedToolUseId(parentToolUseId, block.tool_use_id),
              ...(typeof cliMsg.sourceToolAssistantUUID === 'string' && cliMsg.sourceToolAssistantUUID.trim()
                ? { sourceToolAssistantUUID: cliMsg.sourceToolAssistantUUID }
                : {}),
              ...(parentToolUseId ? { originalToolUseId: block.tool_use_id } : {}),
              content: normalizeAskUserQuestionToolResult(block.content, cliMsg.toolUseResult),
              isError: !!block.is_error,
              parentToolUseId,
            })
          }
        }
      }

      const replay = projectUserReplay(cliMsg)
      if (replay) messages.push(replay)

      return messages
    }

    case 'stream_event': {
      const event = cliMsg.event
      if (!event) return []

      switch (event.type) {
        case 'message_start': {
          const scope = cliStreamScope(cliMsg)
          if (!cliParentToolUseId(cliMsg)) {
            const usage = event.message?.usage
            streamState.serviceTier = reportedServiceTier(usage?.speed) ?? reportedServiceTier(usage?.service_tier)
          }
          const messageId = typeof event.message?.id === 'string'
            ? event.message.id
            : undefined
          if (messageId) {
            streamState.streamedAssistantMessageIds.add(messageId)
            streamState.activeMessageIdsByScope.set(scope, messageId)
            streamState.unidentifiedStreamScopes.delete(scope)
          } else {
            streamState.unidentifiedStreamScopes.add(scope)
          }
          return [{ type: 'status', state: 'thinking', attemptStart: true }]
        }

        case 'content_block_start': {
          const contentBlock = event.content_block
          if (!contentBlock) return []

          const scope = cliStreamScope(cliMsg)
          if (!streamState.activeMessageIdsByScope.has(scope)) {
            streamState.unidentifiedStreamScopes.add(scope)
          }
          const index = event.index ?? 0
          const blockKey = streamBlockKey(scope, index)
          rememberActiveBlockScope(streamState, index, scope)

          if (contentBlock.type === 'tool_use') {
            const parentToolUseId = cliParentToolUseId(cliMsg) ?? (
              scope === ROOT_STREAM_SCOPE ? undefined : scope
            )
            streamState.activeBlockTypes.set(blockKey, 'tool_use')
            // Track tool info so content_block_stop can emit complete data
            streamState.activeToolBlocks.set(blockKey, {
              toolName: contentBlock.name || '',
              toolUseId: contentBlock.id || '',
              inputJson: '',
              parentToolUseId,
            })
            return [{
              type: 'content_start',
              blockType: 'tool_use',
              toolName: contentBlock.name,
              toolUseId: scopedToolUseId(parentToolUseId, contentBlock.id || ''),
              ...(parentToolUseId ? { originalToolUseId: contentBlock.id } : {}),
              parentToolUseId,
            }]
          }

          if (contentBlock.type === 'thinking' || contentBlock.type === 'redacted_thinking') {
            streamState.activeBlockTypes.set(blockKey, 'thinking')
            return [{ type: 'status', state: 'thinking', verb: 'Thinking' }]
          }

          streamState.activeBlockTypes.set(blockKey, 'text')
          return [{ type: 'content_start', blockType: 'text' }]
        }

        case 'content_block_delta': {
          const delta = event.delta
          if (!delta) return []

          if (delta.type === 'text_delta' && delta.text) {
            return [{ type: 'content_delta', text: delta.text }]
          }
          if (delta.type === 'input_json_delta' && delta.partial_json) {
            // Accumulate tool input JSON
            const index = event.index ?? 0
            const activeBlock = resolveActiveBlockKey(streamState, cliMsg, index)
            const toolBlock = activeBlock
              ? streamState.activeToolBlocks.get(activeBlock.key)
              : undefined
            if (!toolBlock) return []
            toolBlock.inputJson += delta.partial_json
            return [{
              type: 'content_delta',
              toolInput: delta.partial_json,
              toolUseId: scopedToolUseId(toolBlock.parentToolUseId, toolBlock.toolUseId),
            }]
          }
          if (delta.type === 'thinking_delta' && delta.thinking) {
            return [{ type: 'thinking', text: delta.thinking }]
          }
          return []
        }

        case 'content_block_stop': {
          const index = event.index ?? 0
          const activeBlock = resolveActiveBlockKey(streamState, cliMsg, index)
          if (!activeBlock) return []
          const blockType = streamState.activeBlockTypes.get(activeBlock.key)
          streamState.activeBlockTypes.delete(activeBlock.key)
          forgetActiveBlockScope(streamState, index, activeBlock.scope)

          if (blockType === 'tool_use') {
            const toolBlock = streamState.activeToolBlocks.get(activeBlock.key)
            streamState.activeToolBlocks.delete(activeBlock.key)
            if (toolBlock) {
              const parentToolUseId =
                cliParentToolUseId(cliMsg) ?? toolBlock.parentToolUseId
              let parsedInput = null
              try { parsedInput = JSON.parse(toolBlock.inputJson) } catch {}

              if (parsedInput !== null) {
                rememberToolParentUseId(streamState, toolBlock.toolUseId, parentToolUseId)
                return [{
                  type: 'tool_use_complete',
                  toolName: toolBlock.toolName,
                  toolUseId: scopedToolUseId(parentToolUseId, toolBlock.toolUseId),
                  ...(parentToolUseId ? { originalToolUseId: toolBlock.toolUseId } : {}),
                  input: parsedInput,
                  parentToolUseId,
                }]
              }

              // JSON parse failed — defer to the assistant message which
              // carries the complete, already-parsed tool input. This is the
              // normal streaming partial-input case, not a fault: keep it at
              // debug so it doesn't surface as a diagnostics warning.
              console.debug(
                `[WS] Tool input JSON parse failed for ${toolBlock.toolName} (${toolBlock.toolUseId}), deferring to assistant message`,
              )
              const messageId = streamState.activeMessageIdsByScope.get(activeBlock.scope)
              streamState.pendingToolBlocks.set(
                pendingToolBlockKey(parentToolUseId, JSON.stringify([messageId, toolBlock.toolUseId])),
                {
                  toolName: toolBlock.toolName,
                  toolUseId: toolBlock.toolUseId,
                  parentToolUseId,
                },
              )
            }
          }
          return []
        }

        case 'message_stop': {
          // message_stop is handled by the 'result' message
          return []
        }

        case 'message_delta': {
          if (!cliParentToolUseId(cliMsg)) {
            const usage = event.usage
            streamState.serviceTier = reportedServiceTier(usage?.speed) ??
              reportedServiceTier(usage?.service_tier) ?? streamState.serviceTier
          }
          return []
        }

        default:
          return []
      }
    }

    case 'control_request': {
      // 权限请求 — CLI 需要用户授权才能执行工具
      if (cliMsg.request?.subtype === 'can_use_tool') {
        return [{
          type: 'permission_request',
          requestId: cliMsg.request_id,
          ...(cliMsg.request.request_instance_id && { requestInstanceId: cliMsg.request.request_instance_id }),
          ...(isPermissionSubmitting(sessionId, cliMsg.request_id) && { submitting: true }),
          toolName: cliMsg.request.tool_name || 'Unknown',
          ...(cliMsg.request.tool_name === 'AskUserQuestion' && { rejectedAttachmentAttemptId: null }),
          toolUseId:
            typeof cliMsg.request.tool_use_id === 'string'
              ? cliMsg.request.tool_use_id
              : undefined,
          input: cliMsg.request.input || {},
          description: cliMsg.request.description,
          ...(typeof cliMsg.request.agent_id === 'string' && cliMsg.request.agent_id.trim()
            ? { agentId: cliMsg.request.agent_id.trim() } : {}),
          ...(cliMsg.request.auto_answer_deadline === null || (typeof cliMsg.request.auto_answer_deadline === 'number' && Number.isFinite(cliMsg.request.auto_answer_deadline))
            ? { autoAnswerDeadline: cliMsg.request.auto_answer_deadline } : {}),
          ...(typeof cliMsg.request.display_name === 'string' &&
          cliMsg.request.display_name.trim()
            ? { displayName: cliMsg.request.display_name.trim() }
            : {}),
        }]
      }
      return []
    }

    case 'control_cancel_request':
      return typeof cliMsg.request_id === 'string' && !conversationService.hasPendingPermissionRequest(sessionId, cliMsg.request_id)
        ? [{
            type: 'permission_resolved',
            requestId: cliMsg.request_id,
            ...(cliMsg.request_instance_id && { requestInstanceId: cliMsg.request_instance_id }),
            permissionType: 'tool',
          }]
        : []

    case 'control_response': {
      const requestId = typeof cliMsg.response?.request_id === 'string'
        ? cliMsg.response.request_id
        : typeof cliMsg.request_id === 'string'
          ? cliMsg.request_id
          : null
      if (!requestId || conversationService.hasPendingPermissionRequest(sessionId, requestId)) return []
      const behavior = cliMsg.response?.response?.behavior
      // Interrupts and model changes use the same response envelope. An
      // approval has a server-owned instance or a legacy permission decision.
      if (!cliMsg.request_instance_id && behavior !== 'allow' && behavior !== 'deny') return []
      return [{
        type: 'permission_resolved',
        requestId,
        ...(cliMsg.request_instance_id && { requestInstanceId: cliMsg.request_instance_id }),
        permissionType: 'tool',
        ...(behavior === 'allow' || behavior === 'deny'
          ? { allowed: behavior === 'allow' }
          : {}),
      }]
    }

    case 'result': {
      // 对话结果（成功或错误）
      const usage = translateCliUsage(cliMsg.usage)
      const timing = translateCliTiming(cliMsg)
      // Renderer reconnects and consumed human guides cannot recover the root
      // trigger from the last user message. Keep host-owned provenance on the
      // terminal frame, including when admission cleanup runs before forwarding.
      const activeTurn = activeUserTurns.get(sessionId)
      const remembered = scheduledTurnResults.get(cliMsg)
      const scheduledTask = remembered?.sessionId === sessionId
        ? remembered.metadata
        : activeTurn && !belongsToEarlierInput(sessionId, activeTurn, cliMsg) ? activeTurn.scheduledTask : undefined
      // Aggregate SDK usage fills missing speed with "standard". Only the
      // provider's raw attempt can confirm which tier actually served it.
      let fastModeStatus: FastModeStatus | undefined = streamState.serviceTier
      if (cliMsg.fast_mode_state === 'cooldown') fastModeStatus = 'cooldown'
      else if (!fastModeStatus && cliMsg.fast_mode_state === 'on') fastModeStatus = 'unconfirmed'
      else if (!fastModeStatus && cliMsg.fast_mode_state === 'off' && conversationService.getSessionRuntimeSelection(sessionId)?.claudeFastMode) {
        fastModeStatus = 'unavailable'
      }
      const completion: ServerMessage = {
        type: 'message_complete', usage,
        ...(fastModeStatus ? { fastModeStatus } : {}),
        ...(timing ? { timing } : {}),
        ...(scheduledTask ? { scheduledTask } : {}),
      }
      // Buffered assistant blocks can arrive as a batch after all raw events
      // for one provider message. Keep deduplication active across the entire
      // batch, then clear it only at the terminal result boundary.
      resetCurrentStreamAttempt(streamState)

      if (cliMsg.is_error) {
        // If the user requested stop, this "error" is just the interrupt
        // result — don't show it as an error in the chat UI.
        // Timing survives an interrupt: the tokens really were generated and paid for,
        // and a cancelled turn is exactly when a client wants to know what it cost.
        if (
          interruptedTurnResultMessages.get(cliMsg) === sessionId ||
          sessionStopRequested.has(sessionId)
        ) {
          return [completion]
        }

        const resultMessage =
          (typeof cliMsg.result === 'string' && cliMsg.result) ||
          (Array.isArray(cliMsg.errors) && cliMsg.errors.length > 0
            ? cliMsg.errors.join('\n')
            : 'Unknown error')
        if (isDuplicateOfLastApiError(streamState.lastApiError, resultMessage)) {
          streamState.lastApiError = undefined
          return [completion]
        }
        // 错误和完成消息都发送
        return [
          {
            type: 'error',
            message: resultMessage,
            code: classifyRuntimeErrorCode(resultMessage, 'CLI_ERROR'),
          },
          completion,
        ]
      }

      streamState.lastApiError = undefined
      return [completion]
    }

    case 'system': {
      const messageUuids = inputTurnUuids(cliMsg)
      if (messageUuids) return [{ type: 'input_turn_start', messageUuids }]
      // 区分不同的 system 子类型
      const subtype = cliMsg.subtype
      if (subtype === 'api_retry') {
        const apiRetryMessage = toApiRetryServerMessage(cliMsg)
        return apiRetryMessage ? [apiRetryMessage] : []
      }
      if (subtype === 'streaming_fallback') {
        // The next attempt is a new stream or a full non-streaming response;
        // neither should inherit raw-event dedup/tool JSON from the failed one.
        resetCurrentStreamAttempt(streamState)
        return [toStreamingFallbackServerMessage(cliMsg)]
      }
      if (subtype === 'init') {
        // CLI 初始化完成 — 缓存 slash commands 并发送模型信息
        // NOTE: Do NOT send status:idle here — the CLI init fires while
        // processing the first user message, and sending idle would reset
        // the frontend's streaming state prematurely.
        cacheSessionInitMetadata(sessionId, cliMsg)
        const messages: ServerMessage[] = [
          // Send model info as a system notification, not a status change
          { type: 'system_notification', subtype: 'init', message: `Model: ${cliMsg.model || 'unknown'}`, data: { model: cliMsg.model } },
        ]
        // Send slash commands to frontend
        const cmds = sessionSlashCommands.get(sessionId)
        if (cmds && cmds.length > 0) {
          messages.push({
            type: 'system_notification',
            subtype: 'slash_commands',
            data: cmds,
          })
        }
        return messages
      }
      if (subtype === 'memory_saved') {
        if (cliMsg.session_id && cliMsg.session_id !== sessionId &&
            cliMsg.session_id !== getSideChat(sessionId)?.cliSessionId) return []
        const writtenPaths = Array.isArray(cliMsg.writtenPaths)
          ? cliMsg.writtenPaths.filter((path: unknown) => typeof path === 'string' && path.trim())
          : []
        if (!writtenPaths.length) return []
        return [{
          type: 'system_notification',
          subtype: 'memory_saved',
          message: cliMsg.message,
          data: {
            ...(typeof cliMsg.uuid === 'string' && cliMsg.uuid && { uuid: cliMsg.uuid }),
            ...(typeof cliMsg.timestamp === 'string' && { timestamp: cliMsg.timestamp }),
            writtenPaths,
            teamCount: typeof cliMsg.teamCount === 'number' ? cliMsg.teamCount : undefined,
            verb: typeof cliMsg.verb === 'string' ? cliMsg.verb : undefined,
          },
        }]
      }
      if (subtype === 'status') {
        if (cliMsg.status === 'compacting') {
          const outputChars = cliMsg.compact_progress?.output_chars
          return [{
            type: 'status',
            state: 'compacting',
            verb: 'Compacting conversation',
            ...(typeof outputChars === 'number' && Number.isFinite(outputChars)
              ? { compactProgress: { outputChars } }
              : {}),
          }]
        }
        // CLI 在权限模式变化时也会 enqueue 一条 status 事件（status:null +
        // permissionMode），用于把恢复后的真实权限（如 ExitPlanMode 退出 plan、
        // Shift+Tab）广播给前端。它带 status:null 但**不是** thinking 信号，
        // 必须在下面的 null→thinking 兜底之前拦截，否则字段会被丢弃，桌面端
        // 选择器就会一直卡在"计划模式"。
        if (isPermissionMode(cliMsg.permissionMode)) {
          return [{ type: 'permission_mode_changed', mode: cliMsg.permissionMode }]
        }
        if (cliMsg.status == null) {
          return [{ type: 'status', state: 'thinking', verb: 'Thinking' }]
        }
        return []
      }
      if (subtype === 'hook_started' || subtype === 'hook_response') {
        // Hook 执行中 — 不转发给前端
        return []
      }
      if (subtype === 'local_command' || subtype === 'local_command_output') {
        const localCommand = extractLocalCommand(cliMsg.content ?? cliMsg.message)
        if (localCommand) {
          streamState.pendingLocalCommand = localCommand
          return []
        }

        const localCommandOutput = extractLocalCommandOutput(
          cliMsg.content ?? cliMsg.message,
          { allowUntagged: subtype === 'local_command_output' },
        )
        if (!localCommandOutput) return []
        const goalEvent = extractGoalEvent(
          localCommandOutput,
          streamState.pendingLocalCommand,
        )
        streamState.pendingLocalCommand = undefined
        if (goalEvent) {
          return [{
            type: 'system_notification',
            subtype: 'goal_event',
            message: goalEvent.message,
            data: goalEvent,
          }]
        }
        return [
          { type: 'content_start', blockType: 'text' },
          { type: 'content_delta', text: localCommandOutput },
        ]
      }
      // Bug #7: 处理 task/team system 消息
      if (subtype === 'task_notification') {
        return [{
          type: 'system_notification',
          subtype: 'task_notification',
          message: cliMsg.message || cliMsg.title,
          data: cliMsg,
        }]
      }
      if (subtype === 'task_started') {
        const notification: ServerMessage = {
          type: 'system_notification',
          subtype: 'task_started',
          message: cliMsg.message || cliMsg.description || 'Task started',
          data: cliMsg,
        }
        // AutoDream is detached maintenance work. Keep it visible in Activity,
        // but do not revive the already-completed foreground turn. A late Agent
        // spawned after Stop is also visible until its stop bookend arrives.
        // The same applies to independent non-Agent task lifecycle after Stop:
        // Activity still needs the event, but chat must remain idle.
        if (
          cliMsg.owner_agent_id ||
          cliMsg.task_type === 'dream' ||
          sessionStopRequested.has(sessionId) ||
          agentStopRequestedSessions.has(sessionId) ||
          !hasLiveUserTurnForClient(sessionId)
        ) {
          return [notification]
        }
        return [
          notification,
          {
            type: 'status',
            state: 'tool_executing',
            verb: cliMsg.message || cliMsg.description || 'Task started',
          },
        ]
      }
      if (subtype === 'task_progress') {
        const notification: ServerMessage = {
          type: 'system_notification',
          subtype: 'task_progress',
          message: cliMsg.message || cliMsg.summary || cliMsg.description || 'Task in progress',
          data: cliMsg,
        }
        if (cliMsg.owner_agent_id || !hasLiveUserTurnForClient(sessionId)) return [notification]
        return [
          notification,
          {
            type: 'status',
            state: 'tool_executing',
            verb: cliMsg.message || cliMsg.summary || cliMsg.description || 'Task in progress',
          },
        ]
      }
      if (subtype === 'agent_tool_activity') {
        // Nested Agents belong to their immediate owning run. Their tool
        // cards must not be flattened into the root session transcript.
        if (typeof cliMsg.owner_agent_id === 'string' && cliMsg.owner_agent_id.trim()) {
          return []
        }
        // Tool activity streamed from a background (async) agent. Re-emit as a
        // normal tool_use_complete / tool_result carrying the parent Agent
        // tool_use_id, so the desktop groups it under the agent card exactly
        // like a synchronous subagent (childToolCallsByParent).
        const activity = cliMsg.activity
        const parentToolUseId =
          typeof cliMsg.tool_use_id === 'string' ? cliMsg.tool_use_id : undefined
        if (activity?.kind === 'tool_use') {
          return [{
            type: 'tool_use_complete',
            toolName: activity.tool_name,
            toolUseId: scopedToolUseId(parentToolUseId, activity.tool_use_id),
            originalToolUseId: activity.tool_use_id,
            input: activity.input,
            parentToolUseId,
          }]
        }
        if (activity?.kind === 'tool_result') {
          return [{
            type: 'tool_result',
            toolUseId: scopedToolUseId(parentToolUseId, activity.tool_use_id),
            originalToolUseId: activity.tool_use_id,
            content: activity.content,
            isError: activity.is_error === true,
            parentToolUseId,
          }]
        }
        return []
      }
      if (subtype === 'session_state_changed') {
        return [{
          type: 'system_notification',
          subtype: 'session_state_changed',
          message: cliMsg.message,
          data: cliMsg,
        }]
      }
      if (subtype === 'compact_boundary') {
        return [{
          type: 'system_notification',
          subtype: 'compact_boundary',
          message: getCompactBoundaryMessage(cliMsg),
          data: cliMsg.compact_metadata ?? cliMsg,
        }]
      }
      // 其他 system 消息
      return []
    }

    case 'prompt_suggestion': {
      const suggestion = typeof cliMsg.suggestion === 'string' ? cliMsg.suggestion.trim() : ''
      return suggestion ? [{ type: 'prompt_suggestion', suggestion }] : []
    }

    default:
      // 未知类型 — 调试输出但不转发
      console.log(`[WS] Unknown CLI message type: ${cliMsg.type}`, JSON.stringify(cliMsg).substring(0, 200))
      return []
  }
}

function sendMessage(ws: SessionConnection, message: ServerMessage) {
  if (message.type === 'native_delivery' && !ws.data.nativeAgentNode) return
  if (message.type === 'native_agent_session') {
    if (!ws.data.nativeAgentNode) return
    // A peer's successful selection cannot authorize this window's pending draft.
    if (ws.data.nativeSelectionFailed && message.state === 'active') message = { ...message, state: 'resume' }
  }
  let outgoing = ws.data.clientKind === 'pet'
    ? toPetServerMessage(message)
    : message
  if (outgoing?.type === 'status' && outgoing.state !== 'idle' && ws.data.clientKind !== 'pet') {
    const stopTurnId = currentStopTurnId(ws.data.sessionId)
    if (stopTurnId) outgoing = { ...outgoing, stopTurnId }
  }
  if (outgoing?.type === 'antigravity_session' && outgoing.snapshot?.configuration) {
    outgoing = { ...outgoing, canConfigure: Boolean(ws.data.localRuntimeControl) }
  }
  if (outgoing?.type === 'antigravity_session' && outgoing.state === 'active' && ws.data.localRuntimeControl &&
      ws.data.localTools?.hasLocalSkills(ws.data.sessionId)) {
    outgoing = { ...outgoing, localSkills: true }
  }
  if (outgoing?.type === 'permission_request' && outgoing.toolName === 'AskUserQuestion' &&
      outgoing.requestId.startsWith('runtime:') && ws.data.localRuntimeControl && ws.data.localTools?.questionImages(ws.data.sessionId)) {
    outgoing = { ...outgoing, input: { ...(outgoing.input as object), questionImages: true } }
  }
  if (outgoing?.type === 'tool_result' && ws.data.mediaRefs) {
    outgoing = projectLiveToolResult(outgoing, ws.data.sessionId)
  }
  if (!outgoing) return
  if (outgoing.type === 'permission_request' && outgoing.submitting && !pendingPermissionTool(ws.data.sessionId, outgoing)) {
    const collisions = ws.data.collidingPermissionIds ??= new Set()
    collisions.add(outgoing.requestId)
  }
  // A client may still display a different, already retired instance. Keep
  // the decision on its real owner and reconcile the shared ID without replay.
  const reconcile = outgoing.type === 'permission_resolved' && outgoing.permissionType === 'tool' &&
    ws.data.collidingPermissionIds?.delete(outgoing.requestId)
  ws.send(JSON.stringify(outgoing))
  if (reconcile) syncPermissionRequests(ws, 'snapshot')
}

function validRuntimeRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value)
}

function sendError(ws: SessionConnection, message: string, code: string, runtimeRequestId?: string) {
  sendMessage(ws, { type: 'error', message, code, ...(validRuntimeRequestId(runtimeRequestId) && { runtimeRequestId }) })
}

function getDisconnectCleanupDelayMs(sessionId: string): number {
  return conversationService.getPendingPermissionRequests(sessionId).length > 0
    ? PENDING_PERMISSION_DISCONNECT_CLEANUP_MS
    : getDisconnectGraceMs()
}

function hasPendingOrActiveUserTurn(sessionId: string): boolean {
  return activeUserTurns.has(sessionId)
}

function hasLiveUserTurnForClient(sessionId: string): boolean {
  const activeTurn = activeUserTurns.get(sessionId)
  return Boolean(activeTurn && (!activeTurn.cancelled || activeTurn.nativeDispatch ||
    (activeTurn.runtimeHost && activeTurn.messageSent)))
}

export function scheduleDisconnectedRuntimeApprovalCleanup(sessionId: string, host: RuntimeHost): void {
  // Keep the first unanswered approval's deadline even if more tools ask later.
  if (hasActiveClients(sessionId) || sessionCleanupTimers.has(sessionId)) return
  if (host.pendingApprovals(sessionId).length) scheduleDisconnectCleanup(sessionId, host)
}

function scheduleDisconnectCleanup(sessionId: string, host?: RuntimeHost): void {
  if (migrationMaintenance.isActive) return
  computerUseApprovalService.cancelSession(sessionId)
  // A newer schedule owns the decision a startup-deferred one was waiting on.
  startupDeferredDisconnectCleanups.delete(sessionId)

  const existing = sessionCleanupTimers.get(sessionId)
  if (existing) clearTimeout(existing)

  const cleanupDelayMs = host?.pendingApprovals(sessionId).length ? PENDING_PERMISSION_DISCONNECT_CLEANUP_MS : getDisconnectCleanupDelayMs(sessionId)
  const cleanupTimer = setTimeout(() => {
    if (sessionCleanupTimers.get(sessionId) !== cleanupTimer) return
    sessionCleanupTimers.delete(sessionId)
    finishDisconnectCleanup(sessionId, cleanupDelayMs, host)
  }, cleanupDelayMs)
  sessionCleanupTimers.set(sessionId, cleanupTimer)
}

function finishDisconnectCleanup(
  sessionId: string,
  cleanupDelayMs: number,
  host?: RuntimeHost,
  settledStartup?: SessionStartup,
): void {
  if (migrationMaintenance.isActive || hasActiveClients(sessionId)) return

  const pendingStartup = sessionStartupPromises.get(sessionId) ?? runtimeTransitionPromises.get(sessionId)
  if (pendingStartup && pendingStartup !== settledStartup) {
    const decision = {}
    startupDeferredDisconnectCleanups.set(sessionId, decision)
    console.log(`[WS] Session ${sessionId} idle grace expired while its CLI was starting; deciding once startup settles`)
    const decideAfterStartup = () => {
      if (startupDeferredDisconnectCleanups.get(sessionId) !== decision) return
      startupDeferredDisconnectCleanups.delete(sessionId)
      finishDisconnectCleanup(sessionId, cleanupDelayMs, host, pendingStartup)
    }
    void pendingStartup.then(decideAfterStartup, decideAfterStartup)
    return
  }

  if (host?.hasSession(sessionId) && (!hasActiveSessionWork(sessionId) || host.pendingApprovals(sessionId).length)) {
    void host.closeSession(sessionId, true).catch(error => console.error('[WS] Runtime cleanup failed', error))
    cleanupSessionRuntimeState(sessionId, { preserveRetryableAgentStops: true })
    return
  }
  const permissionBoundExpired = conversationService
    .getPendingPermissionRequests(sessionId).length > 0
  if (
    !permissionBoundExpired &&
    hasActiveSessionWork(sessionId)
  ) {
    console.log(`[WS] Session ${sessionId} became active during its idle grace period; keeping CLI alive`)
    watchTurnCompletionForCleanup(sessionId)
    return
  }

  console.log(`[WS] Session ${sessionId} not reconnected after ${cleanupDelayMs}ms, stopping CLI subprocess`)
  if (permissionBoundExpired) {
    const turn = activeUserTurns.get(sessionId)
    if (turn) {
      turn.cancelled = true
      turn.localController?.abort()
      turn.replacementAfterStop = false
    }
    forceStopSharedRuntimeForAgentCancellation(sessionId)
    void emitAuthoritativeStoppedForActiveAgents(sessionId)
    return
  }
  conversationService.stopSession(sessionId)
  cleanupSessionRuntimeState(sessionId, { preserveRetryableAgentStops: true })
}

function scheduleDisconnectedSessionCleanupIfIdle(sessionId: string, host?: RuntimeHost): void {
  refreshBackgroundTaskDisconnectCeiling(sessionId)
  if (
    hasActiveClients(sessionId) ||
    hasActiveSessionWork(sessionId)
  ) {
    return
  }

  cancelSessionDisconnectWatcher(sessionId)
  scheduleDisconnectCleanup(sessionId, host)
  watchTurnCompletionForCleanup(sessionId)
}

function watchTurnCompletionForCleanup(sessionId: string): void {
  if (migrationMaintenance.isActive) return
  cancelSessionDisconnectWatcher(sessionId)

  const onComplete = (cliMsg: any) => {
    const cliRunState = trackCliRunState(sessionId, cliMsg)
    const taskLifecycle = trackCliBackgroundTaskLifecycle(sessionId, cliMsg)
    stopLateAgentTaskIfRequested(sessionId, taskLifecycle)
    stopLateNonAgentTaskIfRequested(sessionId, taskLifecycle)
    closeLateNonAgentTaskAfterRuntimeExit(sessionId, taskLifecycle)
    closeStoppedAgentsAfterRuntimeExit(sessionId, cliMsg)
    refreshBackgroundTaskDisconnectCeiling(sessionId)
    if (
      (cliRunState === 'running' || taskLifecycle?.running) &&
      !hasActiveClients(sessionId)
    ) {
      // A pending permission uses a hard 30-minute disconnect bound. A late
      // background task may outlive (or never emit) its terminal notification,
      // so it must not turn that bound into an unbounded watcher. Ordinary idle
      // grace timers are still cancelled while observed work is running.
      if (conversationService.getPendingPermissionRequests(sessionId).length === 0) {
        const cleanupTimer = sessionCleanupTimers.get(sessionId)
        if (cleanupTimer) clearTimeout(cleanupTimer)
        sessionCleanupTimers.delete(sessionId)
        // Arm the hard ceiling for a non-Agent background task that never
        // reports back. Running Agent tasks keep their existing handling: only
        // they can prove their own stop through the Agent finalization path.
        refreshBackgroundTaskDisconnectCeiling(sessionId)
      }
      return
    }
    if (
      cliMsg?.type === 'control_request' &&
      cliMsg.request?.subtype === 'can_use_tool' &&
      !hasActiveClients(sessionId)
    ) {
      // The permission request may arrive after the renderer disconnected.
      // ConversationService records it before notifying this callback, so the
      // cleanup delay resolves to the bounded pending-permission window.
      scheduleDisconnectCleanup(sessionId)
      return
    }

    const foregroundTurnCompleted = cliMsg?.type === 'result'
    const cliRunCompleted = cliRunState === 'idle'
    const backgroundTaskCompleted = taskLifecycle?.running === false
    if (!foregroundTurnCompleted && !cliRunCompleted && !backgroundTaskCompleted) return
    if (hasActiveCliRun(sessionId)) return
    if (hasActiveBackgroundTasks(sessionId) || hasActiveTeamWorkForParent(sessionId)) return
    if (
      !foregroundTurnCompleted &&
      !cliRunCompleted &&
      hasPendingOrActiveUserTurn(sessionId)
    ) return

    cancelSessionDisconnectWatcher(sessionId)
    clearBackgroundTaskDisconnectCeiling(sessionId)
    // All observed work finished while still disconnected — fall back to the
    // bounded idle timer rather than stopping the CLI immediately.
    if (!hasActiveClients(sessionId)) {
      scheduleDisconnectCleanup(sessionId)
    }
  }

  refreshBackgroundTaskDisconnectCeiling(sessionId)
  conversationService.onOutput(sessionId, onComplete)
  sessionDisconnectWatchers.set(sessionId, () => {
    conversationService.removeOutputCallback(sessionId, onComplete)
  })
}

function refreshDisconnectedTurnCleanupWatcher(sessionId: string): void {
  if (
    hasActiveClients(sessionId) ||
    !hasActiveSessionWork(sessionId)
  ) return

  const pendingTimer = sessionCleanupTimers.get(sessionId)
  if (pendingTimer) {
    clearTimeout(pendingTimer)
    sessionCleanupTimers.delete(sessionId)
  }
  watchTurnCompletionForCleanup(sessionId)
}

function cancelSessionDisconnectWatcher(sessionId: string): void {
  const remove = sessionDisconnectWatchers.get(sessionId)
  if (remove) {
    remove()
    sessionDisconnectWatchers.delete(sessionId)
  }
}

function isDisconnectedBackgroundOnlySession(sessionId: string): boolean {
  return !migrationMaintenance.isActive &&
    !hasActiveClients(sessionId) &&
    hasTrackedNonAgentTasks(sessionId) &&
    !hasPendingOrActiveUserTurn(sessionId) &&
    // print.ts reports the run as running until its background tasks end; once
    // the root result is in, that run is waiting on them alone.
    (!hasActiveCliRun(sessionId) || cliRunsAwaitingBackgroundTasks.has(sessionId)) &&
    (activeAgentTasks.get(sessionId)?.size ?? 0) === 0 &&
    !hasActiveTeamWorkForParent(sessionId) &&
    conversationService.getPendingPermissionRequests(sessionId).length === 0 &&
    computerUseApprovalService.getPendingRequests(sessionId).length === 0
}

function refreshBackgroundTaskDisconnectCeiling(sessionId: string): void {
  if (isDisconnectedBackgroundOnlySession(sessionId)) {
    armBackgroundTaskDisconnectCeiling(sessionId)
  } else {
    clearBackgroundTaskDisconnectCeiling(sessionId)
  }
}

function armBackgroundTaskDisconnectCeiling(sessionId: string): void {
  if (backgroundTaskCleanupTimers.has(sessionId)) return
  const timer = setTimeout(() => {
    if (backgroundTaskCleanupTimers.get(sessionId) !== timer) return
    backgroundTaskCleanupTimers.delete(sessionId)
    if (!isDisconnectedBackgroundOnlySession(sessionId)) return
    console.log(
      `[WS] Session ${sessionId} kept alive by background tasks for ${BACKGROUND_TASK_DISCONNECT_MAX_MS}ms without a client; stopping CLI subprocess`,
    )
    forceStopSharedRuntimeForAgentCancellation(sessionId)
    void emitAuthoritativeStoppedForActiveAgents(sessionId)
  }, BACKGROUND_TASK_DISCONNECT_MAX_MS)
  backgroundTaskCleanupTimers.set(sessionId, timer)
}

function clearBackgroundTaskDisconnectCeiling(sessionId: string): void {
  const timer = backgroundTaskCleanupTimers.get(sessionId)
  if (timer) {
    clearTimeout(timer)
    backgroundTaskCleanupTimers.delete(sessionId)
  }
}

function hasTrackedTaskRecords(sessionId: string): boolean {
  return (activeNonAgentTasks.get(sessionId)?.size ?? 0) > 0 ||
    (activeAgentTasks.get(sessionId)?.size ?? 0) > 0
}

function hasTrackedNonAgentTasks(sessionId: string): boolean {
  return [...(activeNonAgentTasks.get(sessionId)?.values() ?? [])]
    .some((task) => !task.localStopConfirmed)
}

function replayPendingPermissionRequests(
  ws: SessionConnection,
  sessionId: string,
): string[] {
  const requests = conversationService.getPendingPermissionRequests(sessionId, true)
  for (const request of requests) {
    const submitting = isPermissionSubmitting(sessionId, request.requestId)
    const rejection = rejectedAttachments.get(request.input)
    const rejectedInputAttemptIds = !submitting && request.toolName === EXIT_PLAN_MODE_TOOL_NAME
      ? rejectedPlanAttemptIds(sessionId, request) : undefined
    sendMessage(ws, {
      type: 'permission_request',
      requestId: request.requestId,
      ...(request.requestInstanceId && { requestInstanceId: request.requestInstanceId }),
      ...(submitting && { submitting: true }),
      ...(rejectedInputAttemptIds && { rejectedInputAttemptIds }),
      ...(request.toolName === 'AskUserQuestion' && {
        rejectedAttachmentAttemptId: !submitting && rejection?.sessionId === sessionId && rejection.requestId === request.requestId
          ? rejection.attemptId : null,
      }),
      toolName: request.toolName,
      ...(request.toolUseId ? { toolUseId: request.toolUseId } : {}),
      input: request.input,
      ...(request.description ? { description: request.description } : {}),
      ...(request.displayName ? { displayName: request.displayName } : {}),
      ...(request.agentId ? { agentId: request.agentId } : {}),
      ...(request.autoAnswerDeadline !== undefined ? { autoAnswerDeadline: request.autoAnswerDeadline } : {}),
    })
  }
  return requests.map((request) => request.requestId)
}

function replayPendingComputerUsePermissionRequests(
  ws: SessionConnection,
  sessionId: string,
): string[] {
  const requests = computerUseApprovalService.getPendingRequests(sessionId)
  for (const request of requests) {
    sendMessage(ws, {
      type: 'computer_use_permission_request',
      requestId: request.requestId,
      request,
    })
  }
  return requests.map((request) => request.requestId)
}

function getDesktopSlashCommand(content: string): ReturnType<typeof parseSlashCommand> {
  const parsed = parseSlashCommand(content.trim())
  if (!parsed || parsed.isMcp) return null
  return parsed
}

function getTitleInputForUserMessage(
  content: string,
  command: ReturnType<typeof parseSlashCommand>,
): string | null {
  if (command?.commandName === 'compact') return null
  if (command?.commandName !== 'goal') return content

  const args = command.args.trim()
  if (!args || args === 'clear') return null
  return args
}

export function createCurrentTurnLocalCommandForwarder(
  command: ReturnType<typeof parseSlashCommand>,
): (cliMsg: any) => boolean {
  let awaitingCurrentTurnLocalCommandOutput = false

  return (cliMsg: any) => {
    if (command && isMatchingCurrentTurnLocalCommand(cliMsg, command)) {
      awaitingCurrentTurnLocalCommandOutput = true
      return true
    }
    if (command?.commandName === 'goal' && isLocalCommandOutputMessage(cliMsg)) {
      const output = extractLocalCommandOutput(
        cliMsg.content ?? cliMsg.message,
        { allowUntagged: cliMsg.subtype === 'local_command_output' },
      )
      if (output && looksLikeGoalCommandOutput(output)) {
        awaitingCurrentTurnLocalCommandOutput = false
        return true
      }
    }
    if (
      awaitingCurrentTurnLocalCommandOutput &&
      isLocalCommandOutputMessage(cliMsg)
    ) {
      awaitingCurrentTurnLocalCommandOutput = false
      return true
    }
    return false
  }
}

function isMatchingCurrentTurnLocalCommand(
  cliMsg: any,
  command: NonNullable<ReturnType<typeof parseSlashCommand>>,
): boolean {
  if (cliMsg?.type !== 'system' || cliMsg?.subtype !== 'local_command') {
    return false
  }
  const localCommand = extractLocalCommand(cliMsg.content ?? cliMsg.message)
  if (!localCommand) return false
  return (
    localCommand.name === command.commandName &&
    localCommand.args.trim() === command.args.trim()
  )
}

function isLocalCommandOutputMessage(cliMsg: any): boolean {
  if (
    cliMsg?.type !== 'system' ||
    (cliMsg?.subtype !== 'local_command' &&
      cliMsg?.subtype !== 'local_command_output')
  ) {
    return false
  }
  return extractLocalCommandOutput(
    cliMsg.content ?? cliMsg.message,
    { allowUntagged: cliMsg.subtype === 'local_command_output' },
  ) !== null
}

// Forced cleanup detaches the registry before close callbacks run. Retire
// the logical connections here as well as on an individual disconnect.
function retireRuntimeClients(clients: Iterable<SessionConnection> | undefined) {
  for (const ws of clients ?? []) {
    ws.data.clientRegistration = null
    confirmedRuntimeRequests.delete(ws)
    rejectedAccountRequests.delete(ws)
  }
}

function addActiveClient(
  sessionId: string,
  ws: SessionConnection,
): void {
  let clients = activeSessions.get(sessionId)
  if (!clients) {
    clients = new Set()
    activeSessions.set(sessionId, clients)
  }
  confirmedRuntimeRequests.delete(ws)
  rejectedAccountRequests.delete(ws)
  ws.data.clientRegistration = Symbol()
  clients.add(ws)
  syncPromptSuggestionClient(sessionId)
}

function removeActiveClient(
  sessionId: string,
  ws: SessionConnection,
): boolean {
  const clients = activeSessions.get(sessionId)
  if (!clients?.has(ws)) return false
  retireRuntimeClients([ws])
  clients.delete(ws)
  if (clients.size === 0) {
    activeSessions.delete(sessionId)
  }
  syncPromptSuggestionClient(sessionId, ws.data.runtimeHost)
  return true
}

async function suggestAfterRuntimeTurn(host: RuntimeHost, sessionId: string, owner: RuntimeSession) {
  const clients = () => [...(activeSessions.get(sessionId) ?? [])]
    .filter(client => client.data.runtimeHost === host && client.data.promptSuggestions)
  const enabled = settingsService.promptSuggestionSignal
  const ready = () => !enabled.aborted && isCurrentRuntime(host, sessionId, owner) && !activeUserTurns.has(sessionId) &&
    !engineOutputs.has(sessionId) && owner.snapshot?.configuration?.permissionMode !== 'plan' && clients().length > 0
  if (!ready() || !await settingsService.getNextPromptSuggestionsEnabled() || !ready()) return
  const suggestion = await suggestRuntimePrompt(host, sessionId, enabled)
  if (!suggestion || !await settingsService.getNextPromptSuggestionsEnabled() || !ready()) return
  for (const client of clients()) sendMessage(client, { type: 'prompt_suggestion', suggestion })
}

function syncPromptSuggestionClient(sessionId: string, departed?: RuntimeHost): void {
  const clients = activeSessions.get(sessionId)
  const present = clients ? [...clients].some((client) => client.data.promptSuggestions === true) : false
  conversationService.setPromptSuggestionClientPresent(sessionId, present)
  if (departed && ![...(clients ?? [])].some(client => client.data.runtimeHost === departed && client.data.promptSuggestions)) {
    cancelRuntimeSuggestion(departed, sessionId)
  }
}

function hasActiveClients(sessionId: string): boolean {
  return (activeSessions.get(sessionId)?.size ?? 0) > 0
}

function removeClientOutputCallback(ws: SessionConnection): void {
  const entry = clientOutputCallbacks.get(ws)
  if (!entry) return
  conversationService.removeOutputCallback(entry.sessionId, entry.callback)
  clientOutputCallbacks.delete(ws)
}

function boundTaskNotificationPersistence(
  persistence: Promise<void>,
  timeoutMs: number,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out saving task notification after ${timeoutMs}ms`))
    }, timeoutMs)
    unrefTimer(timer)

    persistence.then(
      () => {
        clearTimeout(timer)
        resolve()
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function persistCliTaskNotification(
  sessionId: string,
  cliMsg: any,
  options?: { propagateFailure?: boolean; timeoutMs?: number },
): Promise<void> | null {
  const notification = normalizeCliTaskNotification(cliMsg)
  if (!notification) return null

  let sessionWrites = taskNotificationPersistence.get(sessionId)
  if (!sessionWrites) {
    sessionWrites = new Map()
    taskNotificationPersistence.set(sessionId, sessionWrites)
  }
  const eventKey = typeof cliMsg.uuid === 'string' && cliMsg.uuid
    ? cliMsg.uuid
    : JSON.stringify(notification)
  const existing = sessionWrites.get(eventKey)
  if (existing) return existing

  const persistence = sessionService.appendSessionTaskNotification(sessionId, notification)
  const boundedPersistence = options?.timeoutMs === undefined
    ? persistence
    : boundTaskNotificationPersistence(persistence, options.timeoutMs)
  const write = boundedPersistence
    .catch((error) => {
      sessionWrites?.delete(eventKey)
      console.warn(
        `[WS] Failed to persist task notification for ${sessionId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
      if (options?.propagateFailure) throw error
    })
  sessionWrites.set(eventKey, write)
  return write
}

export const __persistCliTaskNotificationForTests = persistCliTaskNotification

function persistThenForwardCliMessage(
  sessionId: string,
  cliMsg: any,
  forward: () => void,
): void {
  const persistence = persistCliTaskNotification(sessionId, cliMsg)
  if (!persistence) {
    forward()
    return
  }

  void persistence
    .then(forward)
    .catch((error) => {
      console.warn(
        `[WS] Failed to forward persisted task notification for ${sessionId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    })
}

// ConversationService passes the same parsed frame to each listener synchronously.
// Advance shared tool input and deferred assistant blocks once, after each socket's gates.
const translatedStreamFrames = new WeakMap<object, { sessionId: string; messages: ServerMessage[] }>()

function translateClientOutput(sessionId: string, cliMsg: any): ServerMessage[] {
  const cached = translatedStreamFrames.get(cliMsg)
  if (cached?.sessionId === sessionId) return cached.messages

  const messages = translateCliMessage(cliMsg, sessionId)
  if (
    (activeSessions.get(sessionId)?.size ?? 0) > 1 &&
    (cliMsg.type === 'stream_event' || cliMsg.type === 'assistant' || isAgentRunMessageFrame(cliMsg))
  ) {
    translatedStreamFrames.set(cliMsg, { sessionId, messages })
    // Recent SDK diagnostics may retain the frame long after delivery.
    queueMicrotask(() => translatedStreamFrames.delete(cliMsg))
  }
  return messages
}

function forwardCliMessageToClient(
  sessionId: string,
  ws: SessionConnection,
  cliMsg: any,
): void {
  handleCliPermissionModeBroadcast(sessionId, cliMsg)
  const serverMsgs = translateClientOutput(sessionId, cliMsg)
  for (const msg of serverMsgs) sendMessage(ws, msg)
  // Completing the leader turn clears renderer prompts; independent workers
  // may still be awaiting an answer, so restore them after that boundary.
  if (serverMsgs.some(msg => msg.type === 'message_complete')) replayPendingPermissionRequests(ws, sessionId)
}

function forwardCliMessageToSessionClients(sessionId: string, cliMsg: any): void {
  const clients = activeSessions.get(sessionId)
  if (!clients || clients.size === 0) return
  handleCliPermissionModeBroadcast(sessionId, cliMsg)
  const serverMsgs = translateCliMessage(cliMsg, sessionId)
  for (const ws of clients) {
    for (const msg of serverMsgs) sendMessage(ws, msg)
    if (serverMsgs.some(msg => msg.type === 'message_complete')) replayPendingPermissionRequests(ws, sessionId)
  }
}

function bindAllClientSessionOutputs(
  sessionId: string,
  options?: {
    shouldForward?: (cliMsg: any) => boolean
  },
): void {
  const clients = activeSessions.get(sessionId)
  if (!clients) return
  for (const ws of clients) {
    bindClientSessionOutput(sessionId, ws, options)
  }
}

function bindClientSessionOutput(
  sessionId: string,
  ws: SessionConnection,
  options?: {
    shouldForward?: (cliMsg: any) => boolean
  },
) {
  if (!conversationService.hasSession(sessionId)) return

  removeClientOutputCallback(ws)

  const callback = (cliMsg: any) => {
    const interruptedResult = !isRuntimeExitResult(sessionId, cliMsg) && consumeInterruptedTurnResult(sessionId, cliMsg)
    acknowledgeActiveTurnReplay(sessionId, cliMsg)
    const transcriptEpoch = sessionTranscriptEpochs.get(sessionId) ?? 0
    trackCliRunState(sessionId, cliMsg)
    const taskLifecycle = trackCliBackgroundTaskLifecycle(sessionId, cliMsg)
    stopLateAgentTaskIfRequested(sessionId, taskLifecycle)
    stopLateNonAgentTaskIfRequested(sessionId, taskLifecycle)
    closeLateNonAgentTaskAfterRuntimeExit(sessionId, taskLifecycle)
    closeStoppedAgentsAfterRuntimeExit(sessionId, cliMsg)
    if (taskLifecycle?.suppressForward) return
    const activeTurn = activeUserTurns.get(sessionId)
    const replacementAwaitingBoundary = activeTurn?.replacementAfterStop === true
    const interruptedEarlierInput = interruptedResult && activeTurn?.messageSent &&
      belongsToEarlierInput(sessionId, activeTurn, cliMsg)
    const stoppedTurnTerminalResult =
      cliMsg?.type === 'result' &&
      sessionStopRequested.has(sessionId) &&
      !replacementAwaitingBoundary &&
      !pendingInterruptedTurnResults.has(sessionId)
    if (
      shouldSuppressCliOutputDuringStop(sessionId, cliMsg, taskLifecycle) &&
      !stoppedTurnTerminalResult && !interruptedEarlierInput && !isRuntimeExitResult(sessionId, cliMsg)
    ) {
      // Until the interrupted result and the replacement's own replay establish
      // an ordering boundary, unscoped output may still belong to the old
      // generation. Once that boundary settles, only its terminal result may
      // pass to every renderer. Task lifecycle must pass so Stop can close
      // Agents, and permission resolutions must pass so open prompts can close.
      return
    }
    if (options?.shouldForward && !options.shouldForward(cliMsg)) {
      return
    }

    const cliPermissionMode = getCliPermissionModeBroadcast(cliMsg)
    if (
      cliPermissionMode &&
      conversationService.isPermissionModeChangePending(sessionId, cliPermissionMode)
    ) {
      return
    }

    const forward = () => {
      if ((sessionTranscriptEpochs.get(sessionId) ?? 0) !== transcriptEpoch) return
      if (!activeSessions.get(sessionId)?.has(ws)) return
      forwardCliMessageToClient(sessionId, ws, cliMsg)
    }

    persistThenForwardCliMessage(sessionId, cliMsg, forward)
  }

  clientOutputCallbacks.set(ws, { sessionId, callback })
  conversationService.onOutput(sessionId, callback)
}

function hasStoppedTurnBoundary(sessionId: string): boolean {
  return sessionStopRequested.has(sessionId) ||
    activeUserTurns.get(sessionId)?.replacementAfterStop === true
}

function isAgentRunMessageFrame(cliMsg: any): boolean {
  return cliMsg?.type === 'system' && cliMsg.subtype === 'agent_run_message'
}

function isAgentScopedPermissionRequest(cliMsg: any): boolean {
  return cliMsg?.type === 'control_request' &&
    cliMsg.request?.subtype === 'can_use_tool' &&
    typeof cliMsg.request.agent_id === 'string' &&
    cliMsg.request.agent_id.trim().length > 0
}

function canAcceptPermissionRequestDuringStop(sessionId: string, cliMsg: any): boolean {
  if (hasStoppedTurnBoundary(sessionId)) return false
  if (!agentStopRequestedSessions.has(sessionId)) return true
  return !isAgentScopedPermissionRequest(cliMsg)
}

function shouldSuppressCliOutputDuringStop(
  sessionId: string,
  cliMsg: any,
  taskLifecycle: CliBackgroundTaskLifecycle | null,
): boolean {
  if (taskLifecycle !== null) return false
  if (isAgentRunMessageFrame(cliMsg)) {
    return agentStopRequestedSessions.has(sessionId) && cliMsg.event_kind === 'message'
  }
  if (cliMsg?.type === 'control_cancel_request' || cliMsg?.type === 'control_response') {
    return false
  }
  if (hasStoppedTurnBoundary(sessionId)) return true
  if (!agentStopRequestedSessions.has(sessionId)) return false
  if (cliMsg?.type === 'control_request') {
    return isAgentScopedPermissionRequest(cliMsg)
  }
  if (cliMsg?.type === 'system' && cliMsg.subtype === 'task_progress') {
    const taskId = typeof cliMsg.task_id === 'string' ? cliMsg.task_id.trim() : ''
    return isAgentTaskType(cliMsg.task_type) ||
      Boolean(taskId && activeAgentTasks.get(sessionId)?.has(taskId))
  }
  return true
}

function getCliPermissionModeBroadcast(cliMsg: any): PermissionMode | null {
  if (
    cliMsg?.type === 'system' &&
    cliMsg.subtype === 'status' &&
    isPermissionMode(cliMsg.permissionMode)
  ) {
    return cliMsg.permissionMode
  }
  return null
}

function handleCliPermissionModeBroadcast(sessionId: string, cliMsg: any): void {
  const mode = getCliPermissionModeBroadcast(cliMsg)
  if (!mode) return

  const currentMode = conversationService.getSessionPermissionMode(sessionId)
  if (currentMode === mode) return

  if (!conversationService.recordSessionPermissionMode(sessionId, mode)) return
  void migrationMaintenance.track(persistSessionPermissionMode(sessionId, mode)).catch((err) => {
    console.warn(`[WS] Failed to persist CLI permission mode broadcast for ${sessionId}:`, err)
  })
}

type RuntimeSettings = RuntimeModes & {
  cliRuntimeId?: ClaudeCodeRuntimeId
  permissionMode?: string
  model?: string
  effort?: string
  thinking?: 'disabled'
  providerId?: string | null
  runtimePreserveProvider?: boolean
  runtimeAccountRevision?: string
}

async function getDefaultOpenAIReasoningEffort(modelId: string): Promise<string> {
  const catalog = await getDesktopOpenAICodexModelCatalog()
  return getOpenAIModelCatalogEntry(modelId, catalog)?.defaultReasoningEffort ?? 'medium'
}

async function getGrokReasoningEfforts(modelId: string): Promise<{
  modelId: string
  defaultEffort?: string
  supportedEfforts: string[]
}> {
  const catalog = await getDesktopGrokModelCatalog()
  const resolvedModelId = resolveGrokModel(modelId)
  const model = catalog.find((entry) => entry.value === resolvedModelId)
  return {
    // A refreshed selection can outlive the in-memory catalog. Only known
    // compatibility aliases may change its ID; another model's metadata must
    // never turn a concrete saved model into the bundled default.
    modelId: resolvedModelId,
    ...(model?.reasoningEffort ? { defaultEffort: model.reasoningEffort } : {}),
    supportedEfforts: model?.supportsReasoningEffort === false
      ? []
      : model?.reasoningEfforts ?? [...MODEL_REASONING_EFFORTS],
  }
}

async function resolveRuntimeEffort(
  providerId: string | null | undefined,
  modelId: string,
  effort: string,
): Promise<{ valid: boolean; effort?: string }> {
  if (isGrokOfficialProviderId(providerId)) {
    const { supportedEfforts } = await getGrokReasoningEfforts(modelId)
    return supportedEfforts.includes(effort)
      ? { valid: true, effort }
      : { valid: false }
  }
  if (providerId === null || providerId === undefined) {
    return VALID_CLAUDE_EFFORT_LEVELS.has(effort)
      ? { valid: true, effort }
      : { valid: false }
  }
  if (isOpenAIOfficialProviderId(providerId)) {
    if (!isOpenAIReasoningEffort(effort)) {
      return { valid: false }
    }

    const catalog = await getDesktopOpenAICodexModelCatalog()
    const model = getOpenAIModelCatalogEntry(modelId, catalog)
    return !model || model.supportedReasoningEfforts.includes(effort)
      ? { valid: true, effort }
      : { valid: false }
  }

  if (!isModelReasoningEffort(effort)) return { valid: false }
  const provider = await providerService.getProvider(providerId).catch(() => null)
  if (!provider) return { valid: false }
  const providerKind = getPresetReasoningProviderKind(provider.presetId)
  const normalizedEffort = normalizeModelReasoningEffort(
    modelId,
    effort,
    resolveEchoFlowSiHubFormat(provider.credentialSource, modelId) ?? provider.apiFormat ?? 'anthropic',
    getModelReasoningCapabilityOverride(
      modelId,
      provider.models,
      getPresetDefaultEnv(provider.presetId),
    ),
    providerKind,
  )
  if (providerKind === 'zhipu_standard_api' && !normalizedEffort) {
    return { valid: false }
  }
  return {
    valid: true,
    ...(normalizedEffort ? { effort: normalizedEffort } : {}),
  }
}

async function normalizeSavedProviderRuntimeEffort(
  providerId: string,
  modelId: string,
  effort: string | undefined,
): Promise<string | undefined> {
  const provider = await providerService.getProvider(providerId).catch(() => null)
  if (!provider) return effort

  const apiFormat = resolveEchoFlowSiHubFormat(provider.credentialSource, modelId) ?? provider.apiFormat ?? 'anthropic'
  const capabilitiesOverride = getModelReasoningCapabilityOverride(
    modelId,
    provider.models,
    getPresetDefaultEnv(provider.presetId),
  )
  const providerKind = getPresetReasoningProviderKind(provider.presetId)
  const profile = resolveModelReasoningProfile(
    modelId,
    apiFormat,
    capabilitiesOverride,
    providerKind,
  )
  const normalizedEffort = effort && isModelReasoningEffort(effort)
    ? normalizeModelReasoningEffort(
      modelId,
      effort,
      apiFormat,
      capabilitiesOverride,
      providerKind,
    )
    : undefined
  return normalizedEffort ?? profile?.defaultReasoningEffort ?? effort
}

function isOfficialRuntimeProvider(providerId: string): boolean {
  return isOpenAIOfficialProviderId(providerId) || isGrokOfficialProviderId(providerId) ||
    isDeepSeekAccountProviderId(providerId)
}

function savedRuntimeSelection(info: SessionLaunchInfo | null): RuntimeOverride | undefined {
  if (!info) return
  const preserveProvider = info.runtimePreserveProvider === true || info.runtimeAccountRevision !== undefined
  if (!info.runtimeModelId && info.runtimeProviderId == null && !preserveProvider) return
  return {
    providerId: info.runtimeProviderId ?? null,
    modelId: info.runtimeModelId ?? '',
    effort: info.effortLevel,
    ...readRuntimeModes(info),
    preserveProvider,
    requireAccount: preserveProvider ? true : info.runtimePreserveProvider,
    runtimeAccountRevision: info.runtimeAccountRevision,
  }
}

function liveRuntimeSelection(sessionId: string): RuntimeOverride | undefined {
  const live = conversationService.getSessionRuntimeSelection(sessionId)
  if (!live) return
  return { providerId: live.providerId, modelId: live.modelId, effort: live.effortLevel, ...readRuntimeModes(live) }
}

// An old record can still identify its owner while the user is signed out.
// Only use the saved mapping here, before marking that owner in session metadata.
function matchesSavedProviderModel(provider: SavedProvider, modelId: string): boolean {
  const source = provider.credentialSource
  if (source?.kind === 'echoflow-main-free') return source.freeModels.includes(modelId)
  if (source?.kind === 'echoflowsihub-app-oauth') return !!resolveEchoFlowSiHubFormat(source, modelId)
  if (source?.kind === 'echoflow-token') return !!provider.apiKey.trim()
  // Compatible endpoints allow custom models outside the configured slots.
  return true
}

// Recheck after asynchronous settings and metadata reads. A peer can publish
// a narrower SiHub catalog without changing the grant or the provider file.
async function providerCanRunModel(provider: SavedProvider, modelId: string): Promise<boolean> {
  if (!await hasCurrentProviderAccount(provider)) return false
  const source = provider.credentialSource
  return source?.kind !== 'echoflowsihub-app-oauth' || echoFlowSiHubOAuthService.canRunModel(source, modelId)
}

function accountRuntimeSettings(runtime?: RuntimeOverride) {
  return runtime?.providerBinding
    ? { runtimePreserveProvider: true, runtimeAccountRevision: runtime.runtimeAccountRevision }
    : {}
}

type RuntimeProviderSnapshot = { runtime: RuntimeOverride; account?: SavedProvider } | 'missing' | 'invalid'

/** Identify the saved owner independently of whether it is still signed in. */
async function readRuntimeProvider(
  runtime: RuntimeOverride, owner?: SessionLaunchInfo | null,
): Promise<RuntimeProviderSnapshot> {
  const { providerId } = runtime
  if (owner?.runtimeAccountRevision !== undefined && owner.runtimeAccountRevision !== runtime.runtimeAccountRevision) {
    return 'invalid'
  }
  if (providerId === null) return runtime.preserveProvider && runtime.requireAccount !== false ? 'invalid' : { runtime }
  if (!providerId.trim()) return 'invalid'
  // A provider-only record can confirm only the model it would actually inherit.
  const inheritMain = !runtime.modelId || (owner?.runtimeProviderId === providerId && !owner.runtimeModelId)
  if (isOfficialRuntimeProvider(providerId)) {
    if (runtime.requireAccount) return 'invalid'
    if (!inheritMain) return { runtime }
    const models = await providerService.getOfficialProviderModels(providerId).catch(() => undefined)
    const modelId = models?.main.trim()
    if (!modelId || (runtime.modelId && runtime.modelId !== modelId)) return 'invalid'
    return { runtime: { ...runtime, modelId } }
  }
  const index = await providerService.listProviders().catch(() => undefined)
  if (!index) return 'invalid'
  const provider = index.providers.find(entry => entry.id === providerId)
  if (!provider) return runtime.preserveProvider || !runtime.modelId ? 'invalid' : 'missing'
  const binding = runtimeProviderBinding(provider)
  if (runtime.requireAccount !== undefined && runtime.requireAccount !== !!binding) return 'invalid'
  if (runtime.providerBinding && runtime.providerBinding !== binding?.providerBinding) return 'invalid'
  if (runtime.runtimeAccountRevision !== undefined && runtime.runtimeAccountRevision !== binding?.runtimeAccountRevision) return 'invalid'
  // Older launches could inherit ANTHROPIC_MODEL and persist only the ID.
  const modelId = inheritMain ? resolveProviderSlotModelId(provider, 'main') : runtime.modelId
  if (runtime.modelId && runtime.modelId !== modelId) return 'invalid'
  if (!modelId.trim() || !matchesSavedProviderModel(provider, modelId)) return 'invalid'
  if (!binding) return { runtime: { ...runtime, modelId } }
  return { runtime: { ...runtime, modelId, ...binding, preserveProvider: true }, account: provider }
}

async function currentRuntimeProvider(stored: RuntimeProviderSnapshot) {
  if (typeof stored === 'string') return stored
  // A login change can leave both the provider and its edit revision intact.
  // Only a missing legacy provider is eligible for compatibility recovery.
  if (stored.account && !await providerCanRunModel(stored.account, stored.runtime.modelId)) return 'invalid' as const
  return stored.runtime
}

async function resolveRuntimeProvider(runtime: RuntimeOverride, owner?: SessionLaunchInfo | null) {
  return currentRuntimeProvider(await readRuntimeProvider(runtime, owner))
}

async function legacyRuntimeFallback(
  sessionId: string, providerId: string, modelId: string, info: SessionLaunchInfo | null,
): Promise<{ override: RuntimeOverride; settings: RuntimeSettings } | undefined> {
  const saved = savedRuntimeSelection(info)
  const selected = runtimeOverrides.get(sessionId)
  if (!modelId || rejectedRuntimeConfigs.has(sessionId) || info?.executionBinding?.providerId ||
      conversationService.getSessionRuntimeSelection(sessionId)) return
  if (selected) {
    // A repeat can confirm its own replacement, even if the default changed.
    if (!matchesRuntime({ providerId, modelId }, selected.requestedConfig) ||
        !matchesRuntimeOwner(sessionId, selected, false, info)) return
    const override = await resolveRuntimeProvider(selected, info)
    if (typeof override === 'string' || override.providerBinding) return
    return { override, settings: {
      providerId: override.providerId, model: override.modelId, effort: override.effort,
    } }
  }
  if (!saved && !info?.transcriptMessageCount) return
  if (saved && (saved.preserveProvider || !matchesRuntime({ providerId, modelId }, saved))) return

  const { settings: defaults, account } = await getDefaultRuntimeSettings()
  if (account) return
  const model = await resolveDefaultRuntimeModel(defaults)
  // The same model, including its 1M spelling, may be billed by another account.
  if (!model?.trim() || baseProviderModelId(model) === baseProviderModelId(modelId)) return
  const override: RuntimeOverride = { providerId: defaults.providerId ?? null, modelId: model, effort: defaults.effort }
  return { override, settings: { ...defaults, model } }
}

export async function getRuntimeSettings(sessionId?: string): Promise<RuntimeSettings> {
  if (!sessionId) return readRuntimeSettings()
  const lifetime = holdRuntimeSession(sessionId)
  const assertCurrent = () => {
    if (!lifetime.current()) {
      throw new ConversationStartupError('Session closed while loading runtime settings.', 'SESSION_DELETED')
    }
  }
  try {
    const settings = await readRuntimeSettings(sessionId, assertCurrent)
    assertCurrent()
    return settings
  } finally {
    lifetime.release()
  }
}

async function readRuntimeSettings(sessionId?: string, assertCurrent?: () => void): Promise<RuntimeSettings> {
  if (sessionId && rejectedRuntimeConfigs.get(sessionId) === RUNTIME_PROVIDER_UNAVAILABLE) {
    throw unavailableRuntimeProvider()
  }
  const launchInfo = sessionId ? await sessionService.getSessionLaunchInfo(sessionId) : null
  assertCurrent?.()
  const cliRuntimeId = resolveClaudeCodeRuntimeId(
    (sessionId ? cliRuntimeOverrides.get(sessionId) : undefined) ?? launchInfo?.cliRuntimeId,
  )
  const sessionPermissionMode = launchInfo?.permissionMode
  const selection = sessionId
    ? runtimeOverrides.get(sessionId) ?? savedRuntimeSelection(launchInfo) ?? liveRuntimeSelection(sessionId)
    : undefined
  if (sessionId && selection) {
    const strict = strictCollaborationRuntimeSessions.has(sessionId)
    if (strict) {
      await resolveSessionRuntime({}, { providerId: selection.providerId, modelId: selection.modelId || 'default',
        ...(selection.effort ? { effortLevel: selection.effort } : {}),
        ...(selection.openAIFastMode !== undefined ? { openAIFastMode: selection.openAIFastMode } : {}),
      })
    }
    const running = conversationService.hasSession(sessionId)
    const stored = await readRuntimeProvider(selection, launchInfo)
    if (typeof stored === 'string') {
      if (selection.approvedPlan) throw ApiError.conflict('The approved provider is unavailable. Select an execution model again.')
      if (strict) throw ApiError.conflict('The selected collaboration provider is unavailable; choose another model')
      const fallback = stored === 'missing' && selection.providerId && !selection.preserveProvider
        ? await legacyRuntimeFallback(sessionId, selection.providerId, selection.modelId, launchInfo)
        : undefined
      if (!fallback) throw unavailableRuntimeProvider()
      const { settings: defaults } = fallback
      return { ...defaults, cliRuntimeId, permissionMode: sessionPermissionMode ?? defaults.permissionMode }
    }
    const runtimeOverride = stored.runtime
    if (runtimeOverride.preserveProvider) {
      const changing = runtimeTransitionPromises.has(sessionId) || deferredRuntimeRestarts.has(sessionId)
      if (!changing && !matchesRuntimeOwner(sessionId, runtimeOverride, running, launchInfo)) throw unavailableRuntimeProvider()
      // Remember a legacy account even if the provider is removed before startup.
      assertCurrent?.()
      if (!runtimeOverrides.has(sessionId)) runtimeOverrides.set(sessionId, runtimeOverride)
    }

    const userSettings = await settingsService.getUserSettings()
    const thinking = resolveDesktopThinkingMode(
      userSettings,
      runtimeOverride.providerId,
    )
    let effort = runtimeOverride.effort
    if (isOpenAIOfficialProviderId(runtimeOverride.providerId)) {
      const catalog = await getDesktopOpenAICodexModelCatalog()
      const model = getOpenAIModelCatalogEntry(runtimeOverride.modelId, catalog)
      // Saved selections may outlive a model's supported effort catalog. The
      // explicit WS selection path stays strict; restoration uses its default.
      effort = effort && isOpenAIReasoningEffort(effort) &&
        (!model || model.supportedReasoningEfforts.includes(effort))
        ? effort
        : model?.defaultReasoningEffort ?? 'medium'
    } else if (isGrokOfficialProviderId(runtimeOverride.providerId)) {
      const grokEffort = await getGrokReasoningEfforts(runtimeOverride.modelId)
      if (strict && grokEffort.modelId !== runtimeOverride.modelId) throw ApiError.conflict('The selected collaboration model is unavailable; choose another model')
      runtimeOverride.modelId = grokEffort.modelId
      effort = effort && grokEffort.supportedEfforts.includes(effort)
        ? effort
        : grokEffort.defaultEffort
    } else if (typeof runtimeOverride.providerId === 'string') {
      effort = await normalizeSavedProviderRuntimeEffort(
        runtimeOverride.providerId,
        runtimeOverride.modelId,
        effort,
      )
    } else if (runtimeOverride.providerId === null) {
      runtimeOverride.modelId = await resolveClaudeOfficialRuntimeModel(
        runtimeOverride.modelId,
      ) ?? runtimeOverride.modelId
    }

    const permissionMode = sessionPermissionMode ?? await settingsService.getPermissionMode().catch(() => undefined)
    if (stored.account && !await providerCanRunModel(stored.account, runtimeOverride.modelId)) throw unavailableRuntimeProvider()
    return {
      cliRuntimeId,
      permissionMode,
      model: runtimeOverride.modelId,
      effort,
      thinking,
      providerId: runtimeOverride.providerId,
      ...accountRuntimeSettings(runtimeOverride),
      ...(runtimeOverride.providerId === null ? readRuntimeModes(runtimeOverride) : {}),
      openAIFastMode: isOpenAIOfficialProviderId(runtimeOverride.providerId) && runtimeOverride.openAIFastMode === true,
    }
  }

  if (sessionId && strictCollaborationRuntimeSessions.has(sessionId)) {
    const { activeId } = await providerService.listProviders()
    await resolveSessionRuntime({ providerId: activeId }, { providerId: activeId, modelId: 'default' })
  }
  const { settings: defaults, account } = await getDefaultRuntimeSettings()
  assertCurrent?.()
  if (sessionId && account && !runtimeOverrides.has(sessionId)) runtimeOverrides.set(sessionId, account)
  return {
    ...defaults,
    cliRuntimeId,
    permissionMode: sessionPermissionMode ?? defaults.permissionMode,
    effort: launchInfo?.effortLevel ?? defaults.effort,
  }
}

async function resolveDefaultRuntimeModel(runtime: RuntimeSettings): Promise<string> {
  if (runtime.model) return runtime.model
  if (runtime.providerId) {
    return (await providerService.getProviderRuntimeEnv(runtime.providerId)).ANTHROPIC_MODEL
  }
  return (await providerService.getOfficialProviderModels('claude-official')).main
}

async function getDefaultRuntimeSettings(): Promise<{ settings: RuntimeSettings; account?: RuntimeOverride }> {
  // Check if a custom provider is active
  const root = getEchoFlowConfigDir()
  const { providers, activeId } = await providerService.listProviders()
  const activeProvider = providers.find(provider => provider.id === activeId)
  let resolvedActiveId = activeId
  if (activeId && !isOfficialRuntimeProvider(activeId) && !activeProvider) {
    console.warn(`[WS] Active provider id is stale, falling back to official provider: ${activeId}`)
    await providerService.activateOfficial(undefined, undefined, activeId)
    resolvedActiveId = null
  }

  const { userSettings, modelSettings, assertCurrent } = await providerService.readActiveModelSettings(resolvedActiveId, root, activeProvider)
  const modelContext =
    typeof modelSettings.modelContext === 'string' && modelSettings.modelContext.trim()
      ? modelSettings.modelContext
      : undefined
  let effort =
    typeof userSettings.effort === 'string' && userSettings.effort.trim()
      ? userSettings.effort
      : undefined
  const thinking = resolveDesktopThinkingMode(userSettings, resolvedActiveId)

  let model: string | undefined
  if (resolvedActiveId) {
    // Provider is active — only consult provider-managed AgentMates settings.
    // Global ~/.claude/settings.json model values must not bleed into provider mode.
    const baseModel =
      typeof modelSettings.model === 'string' && modelSettings.model.trim()
        ? modelSettings.model
        : ''
    if (baseModel) {
      model = baseModel
      if (modelContext) model += `:${modelContext}`
    }
    if (isOpenAIOfficialProviderId(resolvedActiveId)) {
      model = model || OPENAI_DEFAULT_MAIN_MODEL
      effort = await getDefaultOpenAIReasoningEffort(model)
    } else if (isGrokOfficialProviderId(resolvedActiveId)) {
      model = model || GROK_DEFAULT_MAIN_MODEL
      effort = (await getGrokReasoningEfforts(model)).defaultEffort
    } else if (isDeepSeekAccountProviderId(resolvedActiveId)) {
      // Built-in, so absent from the saved list; its models are the preset's.
      model = model || DEEPSEEK_ACCOUNT_PROVIDER.models.main
      effort = await normalizeSavedProviderRuntimeEffort(resolvedActiveId, model, effort)
    } else {
      if (activeProvider && !modelContext && isManagedProviderDefault(activeProvider, model, modelSettings.env)) {
        model = undefined
      }
      if (activeProvider?.credentialSource) {
        model ??= resolveProviderSlotModelId(activeProvider, 'main')
        if (!model || !matchesSavedProviderModel(activeProvider, model)) throw unavailableRuntimeProvider()
      }
      effort = await normalizeSavedProviderRuntimeEffort(
        resolvedActiveId,
        model ?? activeProvider?.models.main ?? '',
        effort,
      )
    }
  } else {
    // Claude Official is represented by a null provider id. Only a valid
    // desktop-managed Claude OAuth token activates the subscription-aware
    // resolver; API-key/PAYG and original third-party settings keep the old path.
    const baseModel =
      typeof userSettings.model === 'string' && userSettings.model.trim()
        ? userSettings.model
        : undefined
    const claudeOfficialModel = await resolveClaudeOfficialRuntimeModel(baseModel)
    model = claudeOfficialModel
      ?? (baseModel ? (modelContext ? `${baseModel}:${modelContext}` : baseModel) : undefined)
  }

  const permissionMode = await settingsService.getPermissionMode().catch(() => undefined)
  await assertCurrent()
  if (activeProvider?.credentialSource && (!model || !await providerCanRunModel(activeProvider, model))) throw unavailableRuntimeProvider()
  // Its ID and model can survive a reauthorization during SDK startup.
  const account = activeProvider?.credentialSource && model ? {
    providerId: activeProvider.id, modelId: model, effort, preserveProvider: true,
    ...runtimeProviderBinding(activeProvider),
  } : undefined
  return {
    account,
    settings: {
      permissionMode, model, effort, thinking, providerId: resolvedActiveId,
      ...accountRuntimeSettings(account),
    },
  }
}

function resolveDesktopThinkingMode(
  settings: Record<string, unknown>,
  providerId?: string | null,
): 'disabled' | undefined {
  if (isOpenAIOfficialProviderId(providerId)) return undefined
  return settings.alwaysThinkingEnabled === false ? 'disabled' : undefined
}

async function buildSessionStartupDiagnosticMessage(
  sessionId: string,
  cause: string,
): Promise<string> {
  const lines = [
    cause,
    '',
    'Desktop service diagnostics:',
    `- sessionId: ${sessionId}`,
  ]

  try {
    const recentWorkDir = lastResolvedStartupWorkDirs.get(sessionId)
    const workDir =
      recentWorkDir ||
      conversationService.getSessionWorkDir(sessionId) ||
      await sessionService.getSessionWorkDir(sessionId)
    lines.push(`- workDir: ${workDir ?? '(unknown)'}`)
  } catch (err) {
    lines.push(`- workDir: failed to resolve (${err instanceof Error ? err.message : String(err)})`)
  }

  const runtimeOverride = runtimeOverrides.get(sessionId)
  if (runtimeOverride) {
    lines.push(`- runtimeOverride.providerId: ${runtimeOverride.providerId ?? '(official)'}`)
    lines.push(`- runtimeOverride.modelId: ${runtimeOverride.modelId}`)
    lines.push(`- runtimeOverride.effort: ${runtimeOverride.effort ?? '(auto)'}`)
  } else {
    lines.push('- runtimeOverride: (none)')
  }

  try {
    const { providers, activeId } = await providerService.listProviders()
    lines.push(`- activeProviderId: ${activeId ?? '(official)'}`)
    lines.push(`- configuredProviders: ${providers.length}`)
    if (providers.length > 0) {
      lines.push(
        `- providerIndex: ${providers
          .map((provider) => `${provider.name} (${provider.id})`)
          .join(', ')}`,
      )
    }
  } catch (err) {
    lines.push(`- providers: failed to read (${err instanceof Error ? err.message : String(err)})`)
  }

  return lines.join('\n')
}

function enqueueRuntimeTransition(
  sessionId: string,
  transition: () => Promise<void>,
): Promise<void> {
  const turn = activeUserTurns.get(sessionId)
  if (turn && !turn.sendStarted) turn.runtimeRevision = (turn.runtimeRevision ?? 0) + 1
  const previous = runtimeTransitionPromises.get(sessionId) ?? Promise.resolve()
  const next = previous
    .catch(() => {})
    .then(transition)
    .finally(() => {
      if (runtimeTransitionPromises.get(sessionId) === next) {
        runtimeTransitionPromises.delete(sessionId)
      }
    })
  runtimeTransitionPromises.set(sessionId, next)
  return next
}

async function waitForRuntimeTransitionBeforeUserTurn(
  ws: SessionConnection,
  input: RuntimeInputMessage,
  turn?: ActiveUserTurnState,
  verifyCli?: { wasRunning: boolean },
): Promise<{ ok: boolean; waited: boolean }> {
  const { sessionId } = ws.data
  const { replyAnchor } = input
  // An input waiting for plan validation has yet to claim the active turn.
  const isCurrent = () => !turn || (activeUserTurns.get(sessionId) === turn && !turn.cancelled &&
    (!turn.runtimeRegistration || turn.runtimeRegistration === ws.data.clientRegistration))
  if (!isCurrent()) return { ok: false, waited: false }
  const refusalId = () => turn ? unsentCliInputId(ws, turn) : cliInputId(ws, input)
  // Stop may replace the admission token before the old result callback runs,
  // or force-kill the CLI without a result. Settle its selections before input.
  applyDeferredRuntimeRestartAfterActiveTurn(ws, sessionId)
  let waited = false
  let pendingRuntimeTransition = runtimeTransitionPromises.get(sessionId)
  while (pendingRuntimeTransition || verifyCli) {
    if (!pendingRuntimeTransition && verifyCli) {
      // A warm CLI skips startup settings. Validate only after the final
      // transition, repeating the read if another selection raced it.
      if (rejectedRuntimeConfigs.has(sessionId) || rejectedCliRuntimeConfigs.has(sessionId)) break
      const revision = turn?.runtimeRevision
      const selection = runtimeOverrides.get(sessionId)
      const runtime = await resolveCliRuntime(sessionId, selection, verifyCli.wasRunning).catch(() => 'invalid' as const)
      if (!isCurrent()) return { ok: false, waited }
      pendingRuntimeTransition = runtimeTransitionPromises.get(sessionId)
      if (pendingRuntimeTransition || revision !== turn?.runtimeRevision || selection !== runtimeOverrides.get(sessionId)) continue
      const actual = conversationService.getSessionRuntimeSelection(sessionId)
      if (typeof runtime === 'string' || (runtime && (actual || runtime.preserveProvider) && !matchesRuntime(runtime, actual))) {
        rejectRuntimeProvider(ws, input.runtimeRequestId)
      } else if (!selection && runtime?.preserveProvider) {
        runtimeOverrides.set(sessionId, runtime)
      }
      break
    }
    waited = true
    try {
      await pendingRuntimeTransition
    } catch (err) {
      if (!isCurrent()) return { ok: false, waited }
      const errMsg = err instanceof Error ? err.message : String(err)
      void diagnosticsService.recordEvent({
        type: 'runtime_transition_failed',
        severity: 'error',
        sessionId,
        summary: errMsg,
        details: err,
      })
      console.error(`[WS] Runtime transition failed before handling user message for ${sessionId}: ${errMsg}`)
      const clientMessageId = refusalId()
      sendMessage(ws, {
        type: 'error', replyAnchor,
        message: `Failed to switch provider/model: ${errMsg}`,
        code: clientMessageId ? 'USER_TURN_FAILED' : 'CLI_RESTART_FAILED',
        ...(clientMessageId && { clientMessageId, retryable: true }),
      })
      sendMessage(ws, { type: 'status', state: 'idle' })
      failSessionChatActivity(sessionId)
      return { ok: false, waited }
    }

    if (!isCurrent()) return { ok: false, waited }
    // A stopped plan may have deferred its restart while this input waited.
    applyDeferredRuntimeRestartAfterActiveTurn(ws, sessionId)
    const nextTransition = runtimeTransitionPromises.get(sessionId)
    pendingRuntimeTransition =
      nextTransition && nextTransition !== pendingRuntimeTransition
        ? nextTransition
        : undefined
  }

  const rejectedCliRuntime = ws.data.nativeSelectionFailed ? NATIVE_OPEN_FAILED : rejectedCliRuntimeConfigs.get(sessionId)
  const rejection = rejectedRuntimeConfigs.get(sessionId)
  const staleRequest = !rejection && !matchesRuntimeRequest(ws, input.runtimeRequestId)
  if (staleRequest) sendError(ws, RUNTIME_PROVIDER_UNAVAILABLE, 'RUNTIME_CONFIG_INVALID', input.runtimeRequestId)
  const rejectedConfig = staleRequest ? RUNTIME_PROVIDER_UNAVAILABLE : rejection
  if (rejectedCliRuntime || rejectedConfig) {
    const message = rejectedCliRuntime === NATIVE_OPEN_FAILED ? NATIVE_OPEN_FAILED : rejectedCliRuntime
      ? `The message was not sent. ${rejectedCliRuntime} Select a valid CLI runtime, then retry.`
      : `The message was not sent. ${rejectedConfig} Select a valid model and reasoning effort, then retry.`
    sendMessage(ws, { type: 'error', replyAnchor, message, code: 'USER_TURN_FAILED', retryable: true, clientMessageId: refusalId() })
    sendMessage(ws, { type: 'status', state: 'idle' })
    failSessionChatActivity(sessionId)
    emitSessionTurnEvent({ type: 'output', sessionId, message: { type: 'result', is_error: true, result: message } })
    return { ok: false, waited }
  }

  return { ok: true, waited }
}

export function sendThemePreview(
  source: AntigravityLocalTools, sessionId: string, draft: Extract<ServerMessage, { type: 'theme_preview' }>['draft'],
) {
  let delivered = false
  for (const client of activeSessions.get(sessionId) ?? []) {
    if (client.data.localTools !== source || !client.data.localRuntimeControl) continue
    sendMessage(client, { type: 'theme_preview', draft })
    delivered = true
  }
  return delivered
}

export function sendBrowserActivities(source: BrowserSessions, sessionId: string, activities: BrowserSummary[]) {
  for (const client of activeSessions.get(sessionId) ?? []) {
    if (client.data.browserSessions === source) sendMessage(client, { type: 'browser_activity', sessionId, activities })
  }
}

export function sendToSession(sessionId: string, message: ServerMessage): boolean {
  const clients = activeSessions.get(sessionId)
  if (!clients || clients.size === 0) return false
  for (const ws of clients) {
    sendMessage(ws, message)
  }
  return true
}

export function updateSessionSlashCommands(
  sessionId: string,
  commands: unknown[],
  options: { notifyClient?: boolean } = {},
): SessionSlashCommand[] {
  const normalized = commands
    .map(normalizeSessionSlashCommand)
    .filter((command): command is SessionSlashCommand => command !== null)

  sessionSlashCommands.set(sessionId, normalized)

  if (options.notifyClient !== false) {
    sendToSession(sessionId, {
      type: 'system_notification',
      subtype: 'slash_commands',
      data: normalized,
    })
  }

  return normalized
}

function normalizeSessionSlashCommand(command: unknown): SessionSlashCommand | null {
  if (typeof command === 'string') {
    return command.trim() ? { name: command, description: '' } : null
  }
  if (!command || typeof command !== 'object') return null

  const record = command as {
    name?: unknown
    command?: unknown
    description?: unknown
    argumentHint?: unknown
  }
  const name =
    typeof record.name === 'string'
      ? record.name
      : typeof record.command === 'string'
        ? record.command
        : ''
  if (!name.trim()) return null

  return {
    name,
    description: typeof record.description === 'string' ? record.description : '',
    ...(typeof record.argumentHint === 'string' ? { argumentHint: record.argumentHint } : {}),
  }
}

export function closeSessionConnection(sessionId: string, reason = 'session closed'): boolean {
  const cleanupTimer = sessionCleanupTimers.get(sessionId)
  if (cleanupTimer) {
    clearTimeout(cleanupTimer)
    sessionCleanupTimers.delete(sessionId)
  }
  computerUseApprovalService.cancelSession(sessionId)
  conversationService.clearOutputCallbacks(sessionId)
  cleanupSessionRuntimeState(sessionId)

  const clients = activeSessions.get(sessionId)
  if (!clients || clients.size === 0) return false

  activeSessions.delete(sessionId)
  syncPromptSuggestionClient(sessionId)
  for (const ws of clients) {
    if (ws.data.runtimeHost) cancelRuntimeSuggestion(ws.data.runtimeHost, sessionId)
    if (activePetClient === ws) activePetClient = null
    clientOutputCallbacks.delete(ws)
    ws.close(1000, reason)
  }
  return true
}

export function getActiveSessionIds(): string[] {
  return Array.from(activeSessions.keys())
}

export function __resetWebSocketHandlerStateForTests(): void {
  mobileActivityClock.clear()
  strictCollaborationRuntimeSessions.clear()
  for (const timer of sessionCleanupTimers.values()) clearTimeout(timer)
  for (const timer of backgroundTaskCleanupTimers.values()) clearTimeout(timer)
  for (const timer of prewarmIdleTimers.values()) clearTimeout(timer)
  for (const remove of sessionDisconnectWatchers.values()) remove()
  for (const tasks of activeAgentTasks.values()) {
    for (const task of tasks.values()) clearAgentStopFinalizationRetry(task)
  }
  for (const clients of activeSessions.values()) retireRuntimeClients(clients)
  activeSessions.clear()
  legacyAccountWrites.clear()
  activePetClient = null
  clientOutputCallbacks.clear()
  taskNotificationPersistence.clear()
  sessionTranscriptEpochs.clear()
  sessionCleanupTimers.clear()
  startupDeferredDisconnectCleanups.clear()
  backgroundTaskCleanupTimers.clear()
  sessionDisconnectWatchers.clear()
  prewarmPendingSessions.clear()
  prewarmedSessions.clear()
  prewarmIdleTimers.clear()
  activeUserTurns.clear()
  engineOutputs.clear()
  deferredAntigravity.clear()
  executingInputUuids.clear()
  imReplyReceipts.clear()
  activeCliRuns.clear()
  cliRunsAwaitingBackgroundTasks.clear()
  activeBackgroundTaskIds.clear()
  activeAgentTasks.clear()
  activeNonAgentTasks.clear()
  authoritativeStoppedTaskIds.clear()
  agentStopRequestedSessions.clear()
  nonAgentStopRequestedSessions.clear()
  runtimeExitStoppedSessions.clear()
  runtimeExitFailedSessions.clear()
  pendingInterruptedTurnResults.clear()
  sessionClearInProgress.clear()
  sessionRewinds.clear()
  sessionStopRequested.clear()
  terminalSessionChatStates.clear()
  legacyQueuedSessionChats.clear()
  interruptedSessionChats.clear()
  runtimeTransitionPromises.clear()
  for (const id of approvalTransitions.keys()) cancelPlanApprovals(id)
  approvalTransitions.clear()
  sessionStartupPromises.clear()
  runtimeOperations.clear()
  for (const [sessionId, callback] of sessionTurnObservers) {
    conversationService.removeOutputCallback(sessionId, callback)
  }
  sessionTurnObservers.clear()
  runtimeOverrides.clear()
  cliRuntimeOverrides.clear()
  deferredCliRuntimeRestarts.clear()
  rejectedCliRuntimeConfigs.clear()
  rejectedRuntimeConfigs.clear()
  runtimeOverrideVersions.clear()
  deferredRuntimeRestarts.clear()
  deferredPermissionModes.clear()
}

export function __markPrewarmPendingForTests(sessionId: string): void {
  prewarmPendingSessions.add(sessionId)
}

export function __markActiveTurnForTests(sessionId: string, runtimeHost?: RuntimeHost): void {
  beginSessionChatActivity(sessionId)
  activeUserTurns.set(sessionId, { messageSent: true, runtimeHost })
}

export function __registerPendingUserTurnForTests(sessionId: string): void {
  beginSessionChatActivity(sessionId)
  activeUserTurns.set(sessionId, { messageSent: false })
}

export function __registerPendingSessionStartupForTests(
  sessionId: string,
  startup: Promise<void>,
): void {
  sessionStartupPromises.set(sessionId, startup)
  const clearStartup = () => {
    if (sessionStartupPromises.get(sessionId) === startup) {
      sessionStartupPromises.delete(sessionId)
    }
  }
  void startup.then(clearStartup, clearStartup)
}

export function __enqueueRuntimeTransitionForTests(
  sessionId: string,
  transition: Promise<void>,
): Promise<void> {
  return enqueueRuntimeTransition(sessionId, () => transition)
}

export function __resolveRuntimeRestartWorkDirForTests(sessionId: string): Promise<string> {
  return resolveRuntimeRestartWorkDir(sessionId)
}

export function __settleActiveTurnForTests(sessionId: string, cliMsg: any, releaseRuntime = false): void {
  settleSessionChatActivity(sessionId, cliMsg)
  const activeTurn = activeUserTurns.get(sessionId)
  if (releaseRuntime && activeTurn) clearActiveUserTurn(sessionId, activeTurn)
  else activeUserTurns.delete(sessionId)
}

export function __flushAntigravityConfigForTests(host: RuntimeHost, sessionId: string): void {
  flushAntigravityConfig(host, sessionId)
}

export function __refreshDisconnectedTurnCleanupWatcherForTests(sessionId: string): void {
  refreshDisconnectedTurnCleanupWatcher(sessionId)
}

export function __markPrewarmedForTests(sessionId: string): void {
  markPrewarmed(sessionId)
}

function getPrewarmIdleTimeoutMs(): number {
  const raw = readLegacyProductEnv('PREWARM_IDLE_TIMEOUT_MS')
  if (!raw) return DEFAULT_PREWARM_IDLE_TIMEOUT_MS
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : DEFAULT_PREWARM_IDLE_TIMEOUT_MS
}
