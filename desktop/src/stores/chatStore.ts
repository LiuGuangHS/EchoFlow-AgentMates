import { useTaskStore } from '@/stores/taskStore'
import { buildPartialToolInputPreview } from '@/lib/toolInputPreview'
import { toolIssuerUuid } from '@/lib/trajectory/chatTarget'
import { parseScheduledTaskResult, validScheduledTaskTrigger } from '@/lib/scheduledTask'
import type { ScheduledTaskTrigger } from '@/types/task'
import {
  attachmentName, attachmentOnlyPlaceholder, imageUpload, isInlineImageAttachment, isInlineImagePath, uploadName,
} from '../../../src/shared/attachmentReferences'
import { isSideChatSession } from '@/lib/sideChatSessions'
import { getSessionSeedWorkDir, getSessionWorkspaceState } from '@/lib/sessionWorkspace'
import { isDesktopRuntime } from '@/lib/desktopRuntime'
import { BUILT_IN_PROVIDER_IDS } from '@/constants/openaiOfficialProvider'
import type { SavedProvider } from '@/types/provider'
import { CHAT_HISTORY_CACHE_BYTES, historyCacheBytes } from '../lib/chatHistoryCache'
import { normalizeSessionReferences, splitSessionReferenceContext } from '@/lib/sessionReferences'
import { create } from 'zustand'
import { boundActivityText, CHAT_TERMINAL_ACTIVITY_MAX_PER_SESSION, CHAT_TERMINAL_ACTIVITY_MAX_TOTAL } from '../lib/chatHistoryBudget'
import { wsManager } from '../api/websocket'
import { connectionSignal, subscribeConnection } from '../api/connectionLifetime'
import { checkUserMessageBudget, userMessageFrame } from '../lib/userMessageBudget'
import { randomRequestId } from '../lib/requestId'
import { getPhoneWorkspace, type PhoneWorkspace } from '@/lib/phoneWorkspace'
import { PHONE_MESSAGE_LIMIT_BYTES } from '../../../src/shared/phoneWorkspace'
import { getCommandMetadata, readStoredPromptCommand, shouldHideCommandMetadataContent } from '../../../src/utils/commandMetadata'
import { hasWorkflowKeyword } from '../../../src/utils/workflows/keyword'
import { ASK_USER_QUESTION_CLARIFY_WITH_QUESTIONS_PREFIX, ASK_USER_QUESTION_EXPIRED_ANSWER_PREFIX } from '../../../src/constants/messages'
import { sessionsApi, type CreateSessionRepositoryOptions, type SessionHistoryPage } from '../api/sessions'
import { ApiError, ApiResponseParseError } from '../api/client'
import { subagentsApi } from '../api/subagents'
import { parseExpertiseSelection, type ExpertiseSelection } from '../../../src/shared/expertise'
import {
  matchPromptCommand, parsePromptCommandContext, type PromptCommandMaterials, type PromptCommandSelection,
} from '../../../src/shared/promptCommand'
import { teamStopTarget } from '../../../src/shared/stopTarget'
import { parseGoalCommandOutput } from '../../../src/shared/goalCommandOutput'
import { useTeamPlanStore } from './teamPlanStore'
import { reconcileMemberReplies, useTeamStore } from './teamStore'
import { useSessionStore } from './sessionStore'
import { useCLITaskStore, type CLITaskSnapshot } from './cliTaskStore'
import { rootWorkflowTaskFilter, useWorkflowStore } from './workflowStore'
import { isPendingRuntime, markRuntimePending, useSessionRuntimeStore } from './sessionRuntimeStore'
import { useSessionCliRuntimeStore, usesBundledCli } from './sessionCliRuntimeStore'
import { useExpertiseStore } from './expertiseStore'
import type { ClaudeCodeRuntimeId } from '../lib/desktopHost'
import { useProviderStore } from './providerStore'
import {
  bindProviderSelection, canUseProviderSelection, getProviderIntent, legacyRuntimeTarget, matchesProviderIntent,
  providerIntent, reconcileRuntimeSelection, resolveActiveProviderRuntimeSelection, resolveProviderSlotModelId, setProviderIntent,
} from '../lib/runtimeSelection'
import { useSettingsStore } from './settingsStore'
import { isModelReasoningEffort } from '../../../src/shared/modelReasoning'
import {
  readRuntimeModes, runtimeApproval, sameRuntimeModes,
  type FastModeStatus, type RuntimeApproval, type RuntimeConfig,
} from '../../../src/shared/runtimeModes'
import { useTabStore } from './tabStore'
import { randomSpinnerVerb } from '../config/spinnerVerbs'
import { notifyDesktop } from '../lib/desktopNotifications'
import { quietInboxNotification } from '../features/taskInbox/inboxReminders'
import { permissionDecision } from '../../../src/shared/sessionAttentionSnapshot'
import { createAsyncRefreshCoalescer } from '../lib/asyncRefreshCoalescer'
import { deriveSessionTitle, isPlaceholderSessionTitle } from '../lib/sessionTitle'
import { t } from '../i18n'
import { useUIStore } from './uiStore'
import {
  VISUAL_SELECTION_BATCH_PROMPT_HEADER,
  VISUAL_SELECTION_PROMPT_FOOTER,
} from '../lib/selectionComposer'
import { hasRunningBackgroundTasks, hasRunningSubagentTasks } from '../lib/backgroundTasks'
import { AGENT_LIFECYCLE_TYPES } from '../types/team'
import { composerMessageAttachments, type ComposerAttachment } from '../lib/composerAttachments'
import { getSessionReferences, type ComposerMention } from '../lib/composerMentions'
import { deliveredReviewNote } from '../lib/workspace/reviewNote'
import { useWorkspaceChatContextStore, type WorkspaceChatReference } from './workspaceChatContextStore'
import type { MessageEntry, SessionListItem } from '../types/session'
import { stripAgentTeamRequest, withAgentTeamRequest } from '../lib/agentTeamRequest'
import type { PermissionMode } from '../types/settings'
import type { RuntimeSelection } from '../types/runtime'
import { isCliInputRefusal, isStopError } from '../types/chat'
import type {
  ActiveGoalState,
  AgentTaskNotification,
  ApiRetryState,
  AttachmentRef,
  BackgroundAgentTask,
  BackgroundAgentTaskUsage,
  ChatState,
  ClientMessage,
  CompactProgress,
  ComputerUsePermissionRequest,
  ComputerUsePermissionResponse,
  GoalEventAction,
  MemoryEventFile,
  StreamingFallbackState,
  UIAttachment,
  UIMessage,
  ServerMessage,
  StopTarget,
  TokenUsage,
  PermissionUpdate,
} from '../types/chat'
import { completedGeneration, type LiveGeneration, type TurnGeneration } from '../lib/sessionUsageMetrics'
import type {
  SlashCommandKind,
  SlashCommandOption,
  SlashCommandSource,
} from '../types/slashCommand'

type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting'

function reconcileProviderRuntimeSelection(sessionId: string, selection: RuntimeSelection, useDefaultCatalog = false): RuntimeSelection {
  const providers = useProviderStore.getState()
  const settings = useSettingsStore.getState()
  const matchingCatalog = useDefaultCatalog && (!settings.activeProviderName ||
    providers.providers.some(provider => provider.id === selection.providerId && provider.name === settings.activeProviderName))
  return reconcileRuntimeSelection(selection, {
    ...providers,
    hasLoadedProviders: providers.hasLoadedProviders && !isSideChatSession(sessionId),
    preserveProvider: !getProviderIntent(selection) && !isPendingRuntime(selection),
    currentModelId: settings.currentModel?.id,
    currentModel: matchingCatalog ? settings.currentModel : undefined,
    availableModels: matchingCatalog ? settings.availableModels : undefined,
    defaultEffortLevel: settings.effortLevel,
  })
}

function expectedLegacyCorrection(sessionId: string, selection: RuntimeSelection) {
  if (getProviderIntent(selection) !== 'restored' || isSideChatSession(sessionId) ||
      BUILT_IN_PROVIDER_IDS.some(id => id === selection.providerId)) return
  const session = useChatStore.getState().sessions[sessionId]
  if (!session?.runtimeRequestIds || session.connectionState !== 'connected') return
  const { providers, activeId, hasLoadedProviders, isLoading, error } = useProviderStore.getState()
  if (!hasLoadedProviders || isLoading || error) return
  return legacyRuntimeTarget(selection, providers, activeId, useSettingsStore.getState().currentModel?.id)
}

function needsRuntimeReceipt(sessionId: string, selection: RuntimeSelection) {
  return typeof getProviderIntent(selection) === 'object' || !!expectedLegacyCorrection(sessionId, selection)
}

function draftModelLoading(intent: ReturnType<typeof getProviderIntent>) {
  if (typeof intent !== 'object' || intent.draftVersion === undefined) return false
  const { isLoading, isActivating } = useProviderStore.getState()
  return isLoading || isActivating
}

function unavailableCliRoute(sessionId: string, selection = useSessionRuntimeStore.getState().selections[sessionId]): boolean {
  if (!selection) return false
  const intent = getProviderIntent(selection)
  if (intent === 'rejected' || draftModelLoading(intent)) return true
  if (selection.providerId === null || BUILT_IN_PROVIDER_IDS.some(id => id === selection.providerId)) {
    return typeof intent === 'object' || intent === 'protected'
  }
  const { providers, hasLoadedProviders } = useProviderStore.getState()
  const provider = providers.find(item => item.id === selection.providerId)
  if (provider) {
    if (!canUseProviderSelection(selection, provider)) return true
    bindProviderSelection(selection, provider)
    return false
  }
  if (!selection.modelId || typeof intent === 'object' || intent === 'protected') return true
  if (!intent && !isPendingRuntime(selection)) setProviderIntent(selection, 'restored')
  if (!hasLoadedProviders) {
    // Wait for the first list before replaying a cold selection to an older host.
    return intent === 'restored' || !isPendingRuntime(selection)
  }
  if (getProviderIntent(selection) === 'restored') return !expectedLegacyCorrection(sessionId, selection)
  return reconcileProviderRuntimeSelection(sessionId, selection).providerId === selection.providerId
}

function reportUnavailableCliRoute(sessionId: string): false {
  const selection = useSessionRuntimeStore.getState().selections[sessionId]
  const provider = useProviderStore.getState().providers.find(item => item.id === selection?.providerId)
  const retiredModel = selection?.modelId && provider && matchesProviderIntent(selection, provider) &&
    !canUseProviderSelection(selection, provider)
  useUIStore.getState().addToast({
    type: 'error', message: retiredModel ? t('echoflowsihub.modelUnavailable') : t('delegation.unavailable'),
  })
  return false
}

function rejectCliFallback(selection: RuntimeSelection, modelId: string, correction: boolean) {
  const intent = getProviderIntent(selection)
  if (typeof intent === 'object' || intent === 'protected' || intent === 'rejected') return true
  if (intent === 'ordinary') return false
  const { providers, hasLoadedProviders } = useProviderStore.getState()
  const provider = providers.find(item => item.id === selection.providerId)
  if (provider) return typeof providerIntent(provider) === 'object'
  if (BUILT_IN_PROVIDER_IDS.some(id => id === selection.providerId)) return false
  return hasLoadedProviders || intent === 'restored' || (correction && selection.modelId === modelId)
}

function rejectAccountSelection(sessionId: string, selection: RuntimeSelection) {
  // Keep the original choice through delayed lists. Only the picker can
  // replace it after a rejected configuration or a corrected account.
  const blocked = { ...selection }
  setProviderIntent(blocked, 'rejected')
  useSessionRuntimeStore.getState().setSelection(sessionId, blocked)
  if (useSessionRuntimeStore.getState().selections[sessionId] !== blocked) return
  useChatStore.setState(state => ({
    sessions: updateSessionIn(state.sessions, sessionId, () => EMPTY_RUNTIME_CONFIRMATION),
  }))
}

function implicitCliSelection(sessionId: string) {
  const { activeId, providers } = useProviderStore.getState()
  const settings = useSettingsStore.getState()
  const configured = resolveActiveProviderRuntimeSelection(
    activeId, settings.activeProviderName, providers, settings.currentModel?.id,
  )
  if (!configured) return
  return reconcileProviderRuntimeSelection(sessionId, { ...configured, effortLevel: settings.effortLevel }, true)
}

// Stored selections may contain extensions from other releases. Only runtime
// configuration fields can travel on this socket, including plan approvals.
function runtimeMessageFields(selection: RuntimeSelection): RuntimeSelection {
  return {
    providerId: selection.providerId,
    modelId: selection.modelId,
    ...(selection.effortLevel && { effortLevel: selection.effortLevel }),
    ...readRuntimeModes(selection),
  }
}

function confirmedAccountRequest(session: PerSessionState | undefined, selection: RuntimeSelection | undefined) {
  if (session?.connectionState !== 'connected' || !selection || session.confirmedRuntime !== selection) return
  return session.confirmedRuntimeRequestId
}

function sendCliRuntimeConfig(sessionId: string, selection: RuntimeSelection, message?: QueuedUserMessage) {
  const owner = connectionSignal()
  const lifecycle = currentHistoryLifecycle(sessionId)
  const reconciled = reconcileProviderRuntimeSelection(sessionId, selection)
  if (reconciled !== selection) useSessionRuntimeStore.getState().setSelection(sessionId, reconciled)
  if (owner.aborted || !isCurrentHistoryLifecycle(sessionId, lifecycle)) return
  const fields = runtimeMessageFields(reconciled)
  const session = useChatStore.getState().sessions[sessionId]
  const confirmed = confirmedAccountRequest(session, reconciled)
  if (confirmed) return confirmed
  const legacyTarget = expectedLegacyCorrection(sessionId, reconciled)
  if (!legacyTarget && typeof getProviderIntent(reconciled) !== 'object') {
    wsManager.send(sessionId, { type: 'set_runtime_config', ...fields })
    return
  }

  if (unavailableCliRoute(sessionId, reconciled)) return
  const editRevision = useProviderStore.getState().providers.find(provider => provider.id === reconciled.providerId)?.editRevision
  const config = {
    type: 'set_runtime_config' as const, ...fields, preserveProvider: !legacyTarget,
    ...(editRevision !== undefined && { editRevision }),
  }
  if (!session) {
    wsManager.send(sessionId, { ...config, runtimeRequestId: randomRequestId() })
    return
  }
  const waiting = session.awaitingRuntime
  if (waiting?.selection === reconciled && waiting.owner === owner) {
    if (message && waiting.message !== message) {
      useChatStore.setState(state => ({
        sessions: updateSessionIn(state.sessions, sessionId, () => ({ awaitingRuntime: { ...waiting, message } })),
      }))
    }
    return waiting.requestId
  }

  const requestId = randomRequestId()
  markRuntimePending(reconciled)
  const cancel = () => {
    const pending = useChatStore.getState().sessions[sessionId]?.awaitingRuntime
    if (pending?.requestId !== requestId) return
    useChatStore.setState(state => ({
      sessions: updateSessionIn(state.sessions, sessionId, () => ({ awaitingRuntime: undefined })),
    }))
    return pending
  }
  useChatStore.setState(state => ({
    sessions: updateSessionIn(state.sessions, sessionId, () => ({
      confirmedRuntime: undefined, confirmedRuntimeRequestId: undefined,
      awaitingRuntime: { selection: reconciled, message, owner, requestId, legacyTarget },
    })),
  }))
  if (useChatStore.getState().sessions[sessionId]?.awaitingRuntime?.requestId !== requestId) return
  if (owner.aborted || !isCurrentHistoryLifecycle(sessionId, lifecycle) ||
      useSessionRuntimeStore.getState().selections[sessionId] !== reconciled || unavailableCliRoute(sessionId, reconciled)) {
    cancel()
    return
  }

  // Leave the input in the editable queue if the host never acknowledges.
  const timeout = setTimeout(() => {
    if (cancel()?.message) reportSendFailure()
  }, 15_000)
  const unsubscribe = useChatStore.subscribe(state => {
    if (state.sessions[sessionId]?.awaitingRuntime?.requestId === requestId) return
    clearTimeout(timeout)
    unsubscribe()
  })
  try {
    wsManager.send(sessionId, { ...config, runtimeRequestId: requestId })
    return requestId
  } catch (error) {
    cancel()
    throw error
  }
}

// The phone editor owns the draft until it can commit its native handoff.
// Ordinary routes can proceed synchronously. Account routes need a receipt.
export function requestPhoneAccountRuntime(sessionId: string) {
  const runtime = useSessionRuntimeStore.getState()
  const stored = runtime.selections[sessionId]
  const selection = stored ?? implicitCliSelection(sessionId)
  if (!selection) return
  if (unavailableCliRoute(sessionId, selection)) return reportUnavailableCliRoute(sessionId)
  if (!needsRuntimeReceipt(sessionId, selection)) return
  if (!promptConnectionReady(sessionId)) return reportSendFailure()
  if (!stored) runtime.setSelection(sessionId, selection)
  if (useSessionRuntimeStore.getState().selections[sessionId] !== selection) return false
  try {
    return sendCliRuntimeConfig(sessionId, selection) ?? false
  } catch {
    return reportSendFailure()
  }
}

export function isAccountRuntimeConfirmed(sessionId: string, requestId: string | undefined) {
  const session = useChatStore.getState().sessions[sessionId]
  const selection = useSessionRuntimeStore.getState().selections[sessionId]
  return !!requestId && confirmedAccountRequest(session, selection) === requestId &&
    !unavailableCliRoute(sessionId, selection)
}

export function waitForAccountRuntime(sessionId: string, requestId: string, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const finish = () => {
      unsubscribe()
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const check = () => {
      const session = useChatStore.getState().sessions[sessionId]
      const waiting = session?.awaitingRuntime
      if (signal.aborted || session?.connectionState !== 'connected' || waiting?.requestId !== requestId ||
          waiting.owner.aborted || waiting.selection !== useSessionRuntimeStore.getState().selections[sessionId]) finish()
    }
    const unsubscribe = useChatStore.subscribe(check)
    signal.addEventListener('abort', finish)
    // The store owns refusal, timeout and disconnect. The caller rechecks the
    // exact receipt after every asynchronous draft write, including a fast ACK.
    check()
  })
}

// A timeout can arrive after the mailbox write. Only a definite refusal
// returns the text to the composer. Otherwise wait for the transcript echo.
export function memberDeliveryRefusal(err: unknown): string | undefined {
  if (!(err instanceof ApiError)) return
  const code = (err.body as { error?: unknown } | null)?.error
  if (code === 'MEMBER_COMMAND_UNSUPPORTED') return t('teams.memberCommandUnsupported')
  if (code === 'MAILBOX_UNAVAILABLE') return t('teams.memberMailboxUnavailable')
  if (err.status === 400 || err.status === 404 || err.status === 409) return err.message
}
type ToolCall = Extract<UIMessage, { type: 'tool_use' }>
type CompactSummaryMessage = Extract<UIMessage, { type: 'compact_summary' }>

export type ComposerDraftState = {
  selectedCommand?: PromptCommandSelection
  input: string
  attachments: ComposerAttachment[]
  agentTeam?: boolean
  /** Only a returned, unsent Android first turn requires a synchronized manual retry. */
  phoneFirstTurn?: { team: boolean; repository?: CreateSessionRepositoryOptions }
  workspaceReferences?: WorkspaceChatReference[]
  /** Inline @-mention pills in the draft, in document order. */
  mentions?: ComposerMention[]
}

export type RepositoryLaunchDraftState = {
  workDir: string
  branch: string | null
  useWorktree: boolean
  /**
   * `branch` is one the launch controls chose on their own, not the user's pick.
   * The controls are mounted again whenever the user returns to the chat, so
   * this is what lets them keep following the checkout instead of launching a
   * branch that has gone stale. Memory only, like the rest of the draft.
   */
  branchAutomatic?: boolean
}

// Earlier servers silently ignore launch options. Require an explicit capability
// before sending a branch selection or requesting a separate checkout.
export function hasRepositoryLaunchChoice(draft?: RepositoryLaunchDraftState | null) {
  return Boolean(draft?.useWorktree || (draft?.branch && !draft.branchAutomatic))
}

function repositoryLaunchOptions(draft?: RepositoryLaunchDraftState | null) {
  if (!draft || !hasRepositoryLaunchChoice(draft)) return
  return {
    ...(!draft.branchAutomatic && draft.branch ? { branch: draft.branch } : {}),
    worktree: draft.useWorktree,
  }
}

type NativeDelivery = {
  messageUuid: string
  state: Extract<ServerMessage, { type: 'native_delivery' }>['state'] | 'pending'
  draft?: string
  fromHistory?: boolean
  queried?: boolean
  recovered?: boolean
}

function awaitingDelivery(delivery?: NativeDelivery) {
  return delivery && ['pending', 'unknown', 'accepted', 'consumed'].includes(delivery.state)
}

type NativeAgentReceipt = Extract<ServerMessage, { type: 'native_agent_session' }>
type NativeAgentState = Omit<NativeAgentReceipt, 'type' | 'state'> & {
  state: NativeAgentReceipt['state'] | 'pending' | 'syncing'
  resume?: boolean
}

export function usesNativeAgent(session?: PerSessionState) {
  return !!session?.nativeAgent && session.nativeAgent.state !== 'available'
}

// A fresh native launch takes its directory from the server session id. The
// repository options can only select a branch or worktree within that project.
export function isNativeLaunchProjectReady(chat: PerSessionState | undefined, session: SessionListItem | undefined) {
  if (chat?.isSwitchingProject) return false
  const requested = chat?.repositoryLaunchDraft?.workDir
  return !requested || requested === getSessionSeedWorkDir(session)
}

export function nativeAgentSelection(
  selection: RuntimeSelection | undefined,
  providers: SavedProvider[],
  activeId: string | null,
  activeProviderName: string | null,
  currentModelId?: string,
) {
  const selected = selection ?? resolveActiveProviderRuntimeSelection(activeId, activeProviderName, providers, currentModelId)
  const provider = providers.find(item => item.id === selected?.providerId)
  const modelId = selected?.modelId.trim()
  if (!provider?.id || !modelId || !provider.apiKey?.trim() || provider.credentialSource ||
      BUILT_IN_PROVIDER_IDS.some(id => id === provider.id || id === provider.presetId) ||
      ['official', 'echoflowsihub', 'magpie'].includes(provider.presetId) || provider.authStrategy === 'dual_dummy' ||
      provider.apiFormat === 'google_vertex' || provider.apiFormat === 'bedrock_converse' ||
      (provider.runtimeKind && provider.runtimeKind !== 'anthropic_compatible')) return
  const slots = Object.keys(provider.models) as Array<keyof SavedProvider['models']>
  if (!slots.some(slot => resolveProviderSlotModelId(provider, slot) === modelId)) return
  return { providerId: provider.id, modelId }
}

export function isEngineUnresolved(session?: PerSessionState) {
  if (usesNativeAgent(session)) return session?.nativeAgent?.state !== 'active'
  const state = session?.antigravity?.state
  return state === 'failed' || state === 'pending' || state === 'resume'
}

export function supportsSessionExpertise(sessionId: string, session?: PerSessionState): boolean {
  // Only a local server that advertised expertise can accept this turn.
  // Check before an edit rewinds history as well as when a queued turn leaves.
  if (useExpertiseStore.getState().status !== 'ready') return false
  const cli = useSessionCliRuntimeStore.getState()
  return !usesNativeAgent(session) && !isEngineUnresolved(session) && session?.antigravity?.state !== 'active' &&
    !isSideChatSession(sessionId) && usesBundledCli(cli, sessionId) &&
    cli.statusBySessionId[sessionId] !== 'pending' &&
    useSessionStore.getState().sessions.find(item => item.id === sessionId)?.agentProfile !== 'lean'
}

// Drafts and replay frames can outlive the selection they were created from.
// An explicit General override has an empty list and must survive a recovered edit.
function expertiseSnapshot(selection?: ExpertiseSelection) {
  const expertise = parseExpertiseSelection(selection)
  return expertise ? { expertise } : {}
}

export type PreparedCliInput = { readonly clientMessageId: string }

// An edit can wait for confirmation and a history refresh. Bind its budgeted
// ID to one write on the original connection, without retaining cancelled edits.
const preparedCliInputs = new WeakMap<PreparedCliInput, {
  sessionId: string
  content: string
  host: ReturnType<typeof captureRewindHost>
  lifecycle: number
}>()

export function prepareCliInput(sessionId: string, content: string): PreparedCliInput | undefined {
  if (content.trimStart().startsWith('/')) return
  const clientMessageId = wsManager.createClientMessageId?.(sessionId)
  if (!clientMessageId) return
  const input = Object.freeze({ clientMessageId })
  preparedCliInputs.set(input, { sessionId, content, host: captureRewindHost(), lifecycle: currentHistoryLifecycle(sessionId) })
  return input
}

type QueuedMessageEdit = {
  text: string
  mentions: ComposerMention[]
  modelText: string
}

// Object spreads keep the original host through edits and refusals. The
// connection and phone bridge must never enter the serialized queue.
const rewindHost = Symbol('rewindHost')

function captureRewindHost() {
  const workspace = getPhoneWorkspace()
  return { owner: connectionSignal(), workspace, projectRoot: workspace?.projectRoot, remote: workspace?.remote }
}

export function isCurrentRewindHost(host: ReturnType<typeof captureRewindHost> | undefined) {
  const workspace = getPhoneWorkspace()
  return !!host && !host.owner.aborted && host.workspace === workspace &&
    host.projectRoot === workspace?.projectRoot && host.remote === workspace?.remote
}

export type QueuedUserMessage = {
  selectedCommand?: PromptCommandSelection
  expertise?: ExpertiseSelection
  /** Never hand off a recovered or interrupted draft automatically. */
  paused?: boolean
  recoveredFromRewind?: true
  [rewindHost]?: ReturnType<typeof captureRewindHost>
  /** Editable source. Only the final content and references go on the wire. */
  composer?: {
    text: string
    mentions: ComposerMention[]
    prefix: string
    slashSkill?: { name: string; modelText: string }
  }
  delivery?: 'uncertain' | 'rejected'
  cliRefusal?: true
  /** A retry can still be the first turn of an empty phone session. */
  firstSend?: true
  /** After disconnect only a matching SDK UUID can confirm the original prompt. */
  interruptedCli?: true | string
  ultracode?: boolean
  sessionReferences?: Array<{ sessionId: string }>
  id: string
  content: string
  attachments?: AttachmentRef[]
  displayContent: string
  displayAttachments?: AttachmentRef[]
  hideDisplayContent?: boolean
  createdAt: number
}

export type ComposerReferenceInsertion = {
  text: string
  /** Follow-up drafts append a paragraph without replacing the current selection. */
  appendParagraph?: boolean
  reference?: {
    kind: 'file'
    path: string
    absolutePath?: string
    name: string
    isDirectory?: boolean
  }
  nonce: number
}

export type ComposerPrefillMode = 'replace' | 'append'

type ComposerPrefill = {
  selectedCommand?: PromptCommandSelection
  expertise?: ExpertiseSelection
  text: string
  attachments?: UIAttachment[]
  mentions?: ComposerMention[]
  sessionReferences?: Array<{ sessionId: string }>
  agentTeam?: boolean
  mode?: ComposerPrefillMode
}

type ApprovalError = 'permission.notSent' | 'permission.outcomeUnknown' | 'permission.attachmentFailed'
type RuntimeOffer = RuntimeApproval & { seq: number }

type ApprovalSubmission = {
  submitting?: boolean
  inputAttemptId?: string
  /** A remote plan can be retried after a refusal snapshot. An uncertain write requires settlement. */
  ownerSubmission?: 'remote' | 'uncertain'
  approvalError?: ApprovalError
}

export type PendingPermission = ApprovalSubmission & {
  requestId: string
  requestInstanceId?: string
  /** Bound to the exact preceding runtime event. Null means a card arrived without an offer. */
  runtimeApproval?: RuntimeApproval | null
  allowAlwaysLabel?: string | null
  parentToolUseId?: string
  toolName: string
  toolUseId?: string
  input: unknown
  description?: string
  displayName?: string
  agentId?: string
  /** Two sources claimed the same wire id. Only the server can retire it. */
  sourceConflict?: boolean
  autoAnswerDeadline?: number | null
  /** Undefined on legacy questions, null when supported with no local upload in flight. */
  attachmentAttemptId?: string | null
  runtimeEcho?: { previous?: RuntimeSelection; selection: RuntimeSelection }
}

type PendingPermissions = Record<string, PendingPermission>

type PendingComputerUsePermission = ApprovalSubmission & {
  requestId: string
  request: ComputerUsePermissionRequest
}

type PendingComputerUsePermissions = Record<string, PendingComputerUsePermission>

export type PerSessionState = {
  nativeAgent?: NativeAgentState
  nativeStopPending?: boolean
  nativeDelivery?: NativeDelivery
  deferRuntimeConfig?: boolean
  antigravity?: {
    state: Extract<ServerMessage, { type: 'antigravity_session' }>['state'] | 'pending'
    modelId?: string
    repositoryLaunch?: boolean
    image?: boolean
    localSkills?: boolean
    canConfigure?: boolean
    configStatus?: Extract<ServerMessage, { type: 'antigravity_session' }>['configStatus'] | 'pending'
  }
  runtimeSnapshot?: Extract<ServerMessage, { type: 'antigravity_session' }>['snapshot']
  runtimeApprovals?: Record<string, RuntimeOffer>
  browserActivities?: Extract<ServerMessage, { type: 'browser_activity' }>['activities']
  messages: UIMessage[]
  chatState: ChatState
  /** In-memory turn provenance; task notifications are delivered by the task notifier. */
  scheduledTaskTurn?: boolean
  /**
   * The CLI's own run state (`session_state_changed`). A run stays `running`
   * while it waits on background tasks and through the replies their
   * notifications trigger; it turns `idle` only when nothing is left to do.
   * Undefined until this connection has seen one.
   */
  cliRunState?: 'running' | 'idle'
  permissionMode?: PermissionMode
  /**
   * The first prompt is resolving the launch branch or waiting for the
   * replacement session. No prompt has been sent to the placeholder.
   */
  isPreparingTurn?: boolean
  connectionState: ConnectionState
  /** True after the server's authoritative reconnect snapshot has arrived. */
  connectionSnapshotReady?: boolean
  /** The current socket can correlate approval refusals with individual submissions. */
  inputAttemptIds?: boolean
  historyStatus?: 'idle' | 'loading' | 'ready' | 'error'
  /** True once durable transcript history has been applied for this lifecycle. */
  historyHydrated?: boolean
  /** Awaiting a native rewind or delete result on the same phone connection. */
  phoneMutationPending?: boolean
  historyError?: string | null
  /** A committed rewind can only retry its read, never the destructive request. */
  rewindHistoryRetry?: { messageId: string; host: ReturnType<typeof captureRewindHost> }
  historyPage?: SessionHistoryPage['page']
  /** True while the server's byte budget left older rows unloaded. */
  historyWindowed?: boolean
  /** An explicit "load earlier" page request is in flight. */
  historyPageLoading?: boolean
  historyRecoveryStatus?: 'loading' | 'ready' | 'incomplete' | 'error'
  streamingText: string
  streamingMessageUuid?: string
  streamingToolInput: string
  activeToolUseId: string | null
  activeToolMessageUuid?: string
  activeToolName: string | null
  activeThinkingId: string | null
  /** Most recently received request, retained as a compatibility mirror. */
  pendingPermission: PendingPermission | null
  /** Authoritative set of outstanding SDK permission requests, keyed by request id. */
  pendingPermissions?: PendingPermissions
  /** Recently retired SDK instances and runtime requests scoped to this session. */
  retiredPermissionInstances?: string[]
  /** Currently displayed Computer Use request; remaining requests stay queued. */
  pendingComputerUsePermission: PendingComputerUsePermission | null
  pendingComputerUsePermissions?: PendingComputerUsePermissions
  tokenUsage: TokenUsage
  /**
   * Bumped each time a compact boundary arrives. The context usage indicator
   * watches this to force an immediate re-read of the (now much smaller)
   * context instead of waiting for the next API response (#743).
   * Optional: legacy persisted sessions predate the field.
   */
  compactCount?: number
  /** Bumped when the server confirms the selected runtime is applied. */
  runtimeConfigReadyCount?: number
  runtimeConfigVersion?: number
  runtimeRequestIds?: boolean
  confirmedRuntime?: RuntimeSelection
  confirmedRuntimeRequestId?: string
  /** A queued row can be released once, by this connection's matching runtime receipt. */
  awaitingRuntime?: {
    selection: RuntimeSelection
    owner: AbortSignal
    requestId: string
    message?: QueuedUserMessage
    legacyTarget?: RuntimeSelection
  }
  fastModeStatus?: FastModeStatus
  /**
   * Characters streamed by the assistant during the current turn (text,
   * thinking, tool input). ÷4 approximates output tokens for the streaming
   * indicator — same estimation the CLI spinner uses. Reset on each send.
   */
  streamingResponseChars: number
  liveGeneration?: LiveGeneration
  lastGeneration?: TurnGeneration
  pendingRuntimeOutput?: { tokens?: number; estimate: boolean }
  runtimeOutputGap?: boolean
  runtimeStartChars?: number
  /** Boundary used to discard one failed, side-effect-free stream attempt. */
  streamAttemptStartIndex?: number
  streamAttemptStartResponseChars?: number
  elapsedSeconds: number
  statusVerb: string
  apiRetry?: ApiRetryState | null
  // 流式恢复/非流式降级提示（活动回合状态，与 apiRetry 同清除时机）。
  streamingFallback?: StreamingFallbackState | null
  slashCommands: SlashCommandOption[]
  agentTaskNotifications: Record<string, AgentTaskNotification>
  backgroundAgentTasks?: Record<string, BackgroundAgentTask>
  stoppingBackgroundTaskIds?: Record<string, boolean>
  pendingBackgroundTaskStopFailures?: Record<string, string>
  stopAllSubagentsRequested?: boolean
  stopTurnId?: string | null
  /** A turn may start and stop before any replay changes the history. */
  turnStartRevision?: number
  pendingStop?: StopTarget & {
    result: Promise<string | undefined>
    finish: (error?: string) => void
    notifyOnFailure: boolean
    approvals: ReadonlySet<PendingPermission | PendingComputerUsePermission>
    historyMutationEpoch: number
  }
  awaitingReconnectSync?: boolean
  /**
   * Background tasks that ended since the model last started an attempt and
   * whose result goes back to the model. An attempt that starts while the
   * session is idle was not sent by anyone: these results reopened the model.
   */
  pendingBackgroundContinue?: BackgroundContinueTask[]
  /** The notice shown for the current turn, withdrawn if a user turn replays. */
  backgroundContinueNoticeId?: string
  /** A socket gap started before this history lifecycle finished hydration. */
  preHydrationSocketGapPending?: boolean
  historyBootstrapDisabled?: boolean
  historyMutationEpoch?: number
  /** UUID-backed saves included in historyMutationEpoch, mergeable on ordinary reads. */
  memoryReceiptRevision?: number
  /** Changes when a directed child stream starts or settles. */
  agentStreamRevision?: number
  replaceHistoryOnCompletion?: boolean
  activeGoal?: ActiveGoalState | null
  activeGoalRevision?: number
  /** A creation, replacement or clear severs inheritance from older history. */
  goalResetRevision?: number
  elapsedTimer: ReturnType<typeof setInterval> | null
  composerPrefill?: (ComposerPrefill & { nonce: number }) | null
  composerInsertion?: ComposerReferenceInsertion | null
  composerDraft?: ComposerDraftState | null
  /** A recovered edit keeps its original expertise for this draft only. */
  composerExpertise?: ExpertiseSelection
  repositoryLaunchDraft?: RepositoryLaunchDraftState | null
  /** The empty session is being replaced after a folder pick, before any turn. */
  isSwitchingProject?: boolean
  queuedUserMessages?: QueuedUserMessage[]
  /** Keep unconfirmed text separate from the sendable row across tab changes. */
  queuedEdit?: Pick<QueuedMessageEdit, 'text' | 'mentions'> & {
    id: string
    originalAccepted?: true
    /** SDK receipt for the original, never the replacement being composed. */
    originalMessageUuid?: string
  }
  /** Optimistic row awaiting a replay or model activity before the next handoff. */
  pendingQueuedMessageId?: string
  pendingCliInputs?: Array<QueuedUserMessage & { messageUuid?: string }>
  /** The next idle belongs to a refused input, ahead of another prompt's first status. */
  cliRefusalPendingIdle?: boolean
  pendingRuntimeGuides?: QueuedUserMessage[]
  pendingRuntimeAttachment?: QueuedUserMessage
  /**
   * Predicted next prompt for the empty composer (`prompt_suggestion`). In
   * memory only; cleared when the user sends or the next turn starts.
   */
  promptSuggestion?: string | null
}

function firstOutputSample(session: PerSessionState) {
  const sample = session.liveGeneration
  if (!sample || sample.firstAt !== undefined) return sample
  return { ...sample, firstAt: Date.now() }
}

// A delayed receipt can confirm an optimistic row or retire its manual retry.
// Editing or resending creates a different draft and leaves the old UUID behind.
const expectedReplayIds = new WeakMap<UIMessage | QueuedUserMessage, string>()

// The bridge can re-enter during a write or disconnect before the first
// directed status. Neither the submitted draft nor its bubble can be reused.
const submittedInputs = new WeakSet<UIMessage | QueuedUserMessage>()

function retainUnconfirmedPrompts(session: PerSessionState) {
  for (const message of session.messages) {
    if (message.type === 'user_text' && message.awaitingReplay) submittedInputs.add(message)
  }
}

function unconfirmedUserAction(
  message: UIMessage | undefined,
  pendingCliInputs: PerSessionState['pendingCliInputs'],
) {
  if (message?.type !== 'user_text' || !message.awaitingReplay || message.transcriptMessageId ||
      getPhoneWorkspace() || submittedInputs.has(message)) return
  const uuid = expectedReplayIds.get(message)
  const input = pendingCliInputs?.find(item => item.id === message.id)
  if (input?.recoveredFromRewind) return
  // A still-pending ordinary prompt can be dismissed locally. Stop and
  // consumption retire the input, leaving the bubble to claim its replay.
  if (uuid && input?.messageUuid === uuid) return 'discard'
  if (!uuid && !input?.messageUuid) return 'replace'
}

export function canReplaceUnconfirmedUserMessage(
  message: UIMessage | undefined,
  pendingCliInputs: PerSessionState['pendingCliInputs'],
): boolean {
  return unconfirmedUserAction(message, pendingCliInputs) === 'replace'
}

// A retry can have the same text and files as its refused predecessor. Its
// first status may arrive after the original replay or a history refresh.
const previousCliReplayIds = new WeakMap<UIMessage | QueuedUserMessage, ReadonlySet<string>>()

function rememberCliRetry(row: UIMessage, queued: QueuedUserMessage | undefined) {
  if (!queued) return
  const previous = previousCliReplayIds.get(queued)
  const uuid = queuedReplayId(queued)
  if (uuid) previousCliReplayIds.set(row, new Set(previous).add(uuid))
  else if (previous) previousCliReplayIds.set(row, previous)
}

// A client ID belongs to one editor snapshot. Never claim a later edit or a
// different phone host that happens to reuse this session ID.
const phoneInputIds = new WeakMap<ComposerDraftState | QueuedUserMessage, string>()

function ownsFirstDraft(sessionId: string, inputId: string) {
  const draft = getPhoneWorkspace()?.getPendingFirstDraft(sessionId)
  return !!draft && phoneInputIds.get(draft) === inputId
}

function rememberFirstTurn(sessionId: string, inputId: string, uuid: string) {
  const workspace = getPhoneWorkspace()
  const draft = workspace?.getPendingFirstDraft(sessionId)
  if (!draft || draft.pendingFirstUuid || phoneInputIds.get(draft) !== inputId) return
  const updated = workspace?.saveSessionDraft(sessionId, { ...draft, pendingFirstUuid: uuid })
  if (updated) phoneInputIds.set(updated, inputId)
}

function identifyInterruptedInput(sessionId: string, session: PerSessionState, inputId: string, uuid: string) {
  const pending = session.queuedUserMessages?.find(item => item.interruptedCli === true && phoneInputIds.get(item) === inputId)
  if (!pending) return
  const identified = { ...pending, interruptedCli: uuid }
  phoneInputIds.set(identified, inputId)
  // A failed bridge call kept the queue ID instead of publishing a user row.
  // The directed status binds this exact attempt without confirming delivery.
  useWorkspaceChatContextStore.getState().updateReviewNotes(sessionId, note =>
    note.queueId === pending.id && note.status === 'unknown'
      ? { ...note, deliveryId: inputId, messageUuid: uuid }
      : note)
  return { pending, identified }
}

function settleFirstDraft(sessionId: string, receipt: string | Set<string>) {
  const workspace = getPhoneWorkspace()
  const uuid = workspace?.getPendingFirstDraft(sessionId)?.pendingFirstUuid
  if (!workspace || !uuid || !(typeof receipt === 'string' ? receipt === uuid : receipt.has(uuid))) return true
  // The native write can synchronously rebind the same session ID.
  const owner = connectionSignal()
  workspace.finishFirstDraft(sessionId)
  return isCurrentPromptHost(owner, workspace)
}

function queuedReplayId(item: QueuedUserMessage) {
  return typeof item.interruptedCli === 'string' ? item.interruptedCli : expectedReplayIds.get(item)
}

function preparingCliHead(session: PerSessionState) {
  return session.pendingCliInputs?.find(input => input.messageUuid && input.id === session.pendingQueuedMessageId)
}

function confirmsQueuedTurn(
  session: PerSessionState,
  replay: Extract<ServerMessage, { type: 'user_message_replay' }>,
  messages: UIMessage[],
  inputId?: string,
) {
  if (!session.pendingQueuedMessageId || replay.guideId) return false
  if (replay.attachmentRequestId || session.pendingRuntimeAttachment) {
    return replay.attachmentRequestId === session.pendingQueuedMessageId &&
      session.pendingRuntimeAttachment?.id === replay.attachmentRequestId
  }
  // Text-only legacy replays can omit images and belong to another window.
  // Keep the tail pending until a matching ID or actual output arrives.
  if (inputId) return inputId === session.pendingQueuedMessageId
  if (!replay.messageUuid) return false
  // A different window can change the stop target while our input is pending.
  if (preparingCliHead(session)) return false
  if (session.stopTurnId) return replay.messageUuid === session.stopTurnId
  // A plain ACP prompt can be replayed without a preceding thinking status.
  // Only the UUID assigned to this queued row confirms the handoff.
  return session.antigravity?.state === 'active' && messages.some(row =>
    row.type === 'user_text' && row.id === session.pendingQueuedMessageId && row.transcriptMessageId === replay.messageUuid)
}

function confirmCliInputs(session: PerSessionState, accepted: (uuid: string) => boolean, legacyInputId?: string) {
  const changes = confirmQueuedInputs(session, item => {
    const uuid = queuedReplayId(item)
    return !!uuid && accepted(uuid)
  })
  const pending = session.pendingCliInputs
  const remaining = pending?.filter(input => input.messageUuid ? !accepted(input.messageUuid) : input.id !== legacyInputId)
  if (remaining?.length !== pending?.length) {
    changes.pendingCliInputs = remaining
    const head = pending?.find(input => input.id === session.pendingQueuedMessageId)
    if (head && !remaining?.includes(head)) changes.pendingQueuedMessageId = undefined
  }
  return changes
}

function confirmQueuedInputs(session: PerSessionState, accepted: (item: QueuedUserMessage) => boolean, replayUuid?: string) {
  const changes: Partial<PerSessionState> = {}
  const queue = session.queuedUserMessages
  const retained = queue?.flatMap(item => {
    if (!accepted(item)) return [item]
    if (session.queuedEdit?.id !== item.id) return []
    // Keep the editor open. Cancelling must not resurrect the accepted text.
    changes.queuedEdit = { ...session.queuedEdit, originalAccepted: true, originalMessageUuid: replayUuid ?? queuedReplayId(item) }
    return [{ ...item, paused: true, cliRefusal: undefined, delivery: undefined, interruptedCli: undefined }]
  })
  if (changes.queuedEdit || retained?.length !== queue?.length) changes.queuedUserMessages = retained
  return changes
}

function cliInputsAfterHistory(session: PerSessionState, rows: UIMessage[]) {
  return confirmCliInputs(session, uuid => rows.some(row =>
    row.type === 'user_text' && row.transcriptMessageId === uuid))
}

function confirmCliReviews(sessionId: string, session: PerSessionState, consumed: ReadonlySet<string>) {
  const context = useWorkspaceChatContextStore.getState()
  for (const input of session.pendingCliInputs ?? []) {
    if (input.messageUuid && consumed.has(input.messageUuid)) {
      context.confirmReviewDelivery(sessionId, input.id, {
        messageUuid: input.messageUuid,
        startingBatch: session.chatState === 'idle' ? consumed : undefined,
      })
    }
  }
  context.updateReviewNotes(sessionId, note => {
    if (!note.deliveryId || !note.messageUuid) return note
    if (!consumed.has(note.messageUuid)) {
      // The next batch can start without a status change or a result for the previous one.
      return note.status === 'delivered' && !note.turnOutcome
        ? { ...note, startingBatch: undefined, turnOutcome: 'unknown', updatedAt: Date.now() }
        : note
    }
    // On a socket gap only the comment retains the assigned SDK identity.
    if (note.status === 'unknown' && note.turnOutcome && !note.queueId) return deliveredReviewNote(note)
    // The queue observer treats removal as cancellation. Settle the original
    // comment first, without crediting a later turn for this late receipt.
    if ((note.status !== 'failed' && note.status !== 'unknown') || !note.queueId) return note
    const retry = session.queuedUserMessages?.find(item => item.id === note.queueId)
    if (!retry || queuedReplayId(retry) !== note.messageUuid) return note
    if (retry.id !== note.deliveryId && phoneInputIds.get(retry) !== note.deliveryId) return note
    return deliveredReviewNote({ ...note, turnOutcome: note.turnOutcome ?? 'unknown' })
  })
}

// Posting to the Android bridge does not prove that its socket wrote the frame.
// The first draft already owns its bytes. Everything else needs one paused copy.
function phoneRecoveryQueue(id: string, session: PerSessionState) {
  const queue = session.queuedUserMessages ?? []
  const pending = session.pendingCliInputs?.filter(input => !ownsFirstDraft(id, input.id))
  const recovered = runtimeRecoveryEntries(session)
  for (const { messageUuid, ...input } of pending ?? []) {
    recovered.push({ ...input, paused: true, delivery: 'uncertain', interruptedCli: messageUuid || true })
  }
  if (!recovered.length) return queue
  return [...recovered, ...queue].sort((a, b) => a.createdAt - b.createdAt)
}

function interruptedPhoneInputs(id: string, session: PerSessionState) {
  if (!getPhoneWorkspace() || !session.pendingCliInputs?.length) return {}
  const pending = new Set(session.pendingCliInputs.map(input => input.id))
  for (const guide of session.pendingRuntimeGuides ?? []) pending.add(guide.id)
  if (session.pendingRuntimeAttachment) pending.add(session.pendingRuntimeAttachment.id)
  return {
    pendingCliInputs: undefined,
    pendingQueuedMessageId: undefined,
    messages: session.messages.filter(row => row.type !== 'user_text' || !pending.has(row.id) || !!row.transcriptMessageId),
    queuedUserMessages: phoneRecoveryQueue(id, session),
  }
}

const EMPTY_RUNTIME_CONFIRMATION = { awaitingRuntime: undefined, confirmedRuntime: undefined, confirmedRuntimeRequestId: undefined }
const EMPTY_GENERATION = { liveGeneration: undefined, pendingRuntimeOutput: undefined, runtimeStartChars: undefined }
const EMPTY_TEXT_STREAM = { streamingText: '', streamingMessageUuid: undefined }
const EMPTY_TOOL_STREAM = { streamingToolInput: '', activeToolUseId: null, activeToolMessageUuid: undefined, activeToolName: null }

function runtimeRecoveryEntries(session: PerSessionState): QueuedUserMessage[] {
  const pending = [...(session.pendingRuntimeGuides ?? [])]
  if (session.pendingRuntimeAttachment) pending.push(session.pendingRuntimeAttachment)
  return pending.map(item => ({ ...item, delivery: 'uncertain', ...(getPhoneWorkspace() && { paused: true }) }))
}

function recoverRuntimeInputs(session: PerSessionState, messages = session.messages) {
  const pending = runtimeRecoveryEntries(session)
  if (!pending.length) return {}
  const ids = new Set(pending.map(item => item.id))
  return {
    messages: messages.filter(item => !ids.has(item.id) || item.type !== 'user_text' || !(item.optimisticQueued || item.awaitingReplay)),
    pendingRuntimeGuides: undefined,
    pendingRuntimeAttachment: undefined,
    queuedUserMessages: [
      ...pending,
      ...(session.queuedUserMessages ?? []),
    ].sort((left, right) => left.createdAt - right.createdAt),
  }
}

function sendRuntimeFrame(
  sessionId: string,
  frame: Parameters<typeof wsManager.send>[1],
  onUnknown?: () => false,
  beforeWrite?: () => boolean,
) {
  if (frame.type === 'user_message') {
    const session = useChatStore.getState().sessions[sessionId]
    if (frame.attachments?.some(item => !item.path && !item.data)) {
      useUIStore.getState().addToast({ type: 'error', message: t('chat.antigravity.invalidAttachment') })
      return false
    }
    if (!session?.antigravity?.image && frame.attachments?.some(isInlineImageAttachment)) {
      useUIStore.getState().addToast({ type: 'info', message: t('settings.runtime.antigravity.imageUnsupported') })
      return false
    }
  }
  return sendConnectedFrame(sessionId, frame, onUnknown, beforeWrite)
}

function promptConnectionReady(sessionId: string) {
  const session = useChatStore.getState().sessions[sessionId]
  if (session?.connectionState !== 'connected' || session.awaitingReconnectSync) return false
  const owner = connectionSignal()
  const workspace = getPhoneWorkspace()
  try {
    return wsManager.isSynchronized(sessionId) && isCurrentPromptHost(owner, workspace) &&
      useChatStore.getState().sessions[sessionId] === session
  } catch {
    return false
  }
}

function isCurrentPromptHost(owner: AbortSignal, workspace: PhoneWorkspace | null) {
  return workspace === getPhoneWorkspace() && (!owner.aborted || (!workspace && isDesktopRuntime()))
}

function reportSendFailure(): false {
  useUIStore.getState().addToast({ type: 'error', message: t('chat.antigravity.sendFailed') })
  return false
}

function sendConnectedFrame(sessionId: string, frame: ClientMessage, onUnknown?: () => false, beforeWrite?: () => boolean) {
  let attempted = false
  try {
    if (!wsManager.isConnected(sessionId)) throw new Error('Session disconnected')
    if (beforeWrite && !beforeWrite()) return false
    attempted = true
    wsManager.send(sessionId, frame)
    return true
  } catch {
    return attempted && onUnknown ? onUnknown() : reportSendFailure()
  }
}

const DEFAULT_SESSION_STATE: PerSessionState = {
  messages: [],
  chatState: 'idle',
  isPreparingTurn: false,
  connectionState: 'disconnected',
  connectionSnapshotReady: false,
  historyStatus: 'idle',
  historyHydrated: false,
  historyError: null,
  ...EMPTY_TEXT_STREAM,
  ...EMPTY_TOOL_STREAM,
  activeThinkingId: null,
  pendingPermission: null,
  pendingPermissions: {},
  pendingComputerUsePermission: null,
  pendingComputerUsePermissions: {},
  tokenUsage: { input_tokens: 0, output_tokens: 0 },
  compactCount: 0,
  runtimeConfigReadyCount: 0,
  streamingResponseChars: 0,
  elapsedSeconds: 0,
  statusVerb: '',
  apiRetry: null,
  streamingFallback: null,
  slashCommands: [],
  agentTaskNotifications: {},
  backgroundAgentTasks: {},
  stoppingBackgroundTaskIds: {},
  pendingBackgroundTaskStopFailures: {},
  stopAllSubagentsRequested: false,
  awaitingReconnectSync: false,
  preHydrationSocketGapPending: false,
  historyBootstrapDisabled: false,
  historyMutationEpoch: 0,
  agentStreamRevision: 0,
  replaceHistoryOnCompletion: false,
  activeGoal: null,
  activeGoalRevision: 0,
  elapsedTimer: null,
  composerPrefill: null,
  composerInsertion: null,
  composerDraft: null,
  repositoryLaunchDraft: null,
  queuedUserMessages: [],
  promptSuggestion: null,
}

export function createDefaultSessionState(sessionId?: string): PerSessionState {
  return {
    ...DEFAULT_SESSION_STATE,
    messages: [],
    tokenUsage: { input_tokens: 0, output_tokens: 0 },
    // A composer or prefill may materialize the session before connectToSession.
    queuedUserMessages: (sessionId && getPhoneWorkspace()?.getQueue(sessionId)) || [],
  }
}

function getPendingPermissionRecord(
  session: Pick<PerSessionState, 'pendingPermission' | 'pendingPermissions'>,
): PendingPermissions {
  const pendingPermissions = { ...(session.pendingPermissions ?? {}) }
  if (session.pendingPermission && !pendingPermissions[session.pendingPermission.requestId]) {
    pendingPermissions[session.pendingPermission.requestId] = session.pendingPermission
  }
  return pendingPermissions
}

function getPendingComputerUsePermissionRecord(
  session: Pick<PerSessionState, 'pendingComputerUsePermission' | 'pendingComputerUsePermissions'>,
): PendingComputerUsePermissions {
  const pendingPermissions = { ...(session.pendingComputerUsePermissions ?? {}) }
  if (
    session.pendingComputerUsePermission &&
    !pendingPermissions[session.pendingComputerUsePermission.requestId]
  ) {
    pendingPermissions[session.pendingComputerUsePermission.requestId] =
      session.pendingComputerUsePermission
  }
  return pendingPermissions
}

function getCurrentComputerUsePermission(
  pendingPermissions: PendingComputerUsePermissions,
  currentPermission: PendingComputerUsePermission | null,
): PendingComputerUsePermission | null {
  return (currentPermission
    ? pendingPermissions[currentPermission.requestId]
    : undefined) ?? Object.values(pendingPermissions)[0] ?? null
}

export function hasPendingPermissionRequests(session: PerSessionState): boolean {
  return Object.keys(getPendingPermissionRecord(session)).length > 0 ||
    Object.keys(getPendingComputerUsePermissionRecord(session)).length > 0
}

// A tab reopen or the lead's completion can precede the owner's decision.
// Keep only outstanding locks. Runtime offers expire with their turn.
function pendingSubmissions(session: PerSessionState, reason: 'reconnect' | 'completion') {
  const pendingPermissions = Object.fromEntries(Object.entries(getPendingPermissionRecord(session))
    .filter(([, request]) => request.submitting && (reason === 'reconnect' || !isRuntimePermission(request))))
  const pendingComputerUsePermissions = Object.fromEntries(Object.entries(getPendingComputerUsePermissionRecord(session))
    .filter(([, request]) => request.submitting))
  const pendingPermission = Object.values(pendingPermissions).at(-1) ?? null
  const pendingComputerUsePermission = getCurrentComputerUsePermission(pendingComputerUsePermissions, session.pendingComputerUsePermission)
  const chatState: ChatState = pendingPermission || pendingComputerUsePermission ? 'permission_pending' : 'idle'
  return { pendingPermissions, pendingPermission, pendingComputerUsePermissions, pendingComputerUsePermission, chatState }
}

export function canSendQueuedUserMessage(
  session: PerSessionState,
  message: QueuedUserMessage,
  listedSession?: SessionListItem | null,
): boolean {
  if (session.queuedEdit?.id === message.id || session.connectionState !== 'connected' || session.awaitingReconnectSync) return false
  if (usesNativeAgent(session) || isEngineUnresolved(session) || hasPendingAskUserQuestion(session)) return false
  if (message.paused && getPhoneWorkspace() &&
      (session.chatState !== 'idle' || !session.connectionSnapshotReady || session.historyStatus !== 'ready')) return false
  const runtime = session.antigravity?.state === 'active'
  if (message.recoveredFromRewind) {
    if (session.rewindHistoryRetry || message.delivery === 'uncertain' || submittedInputs.has(message) || !isCurrentRewindHost(message[rewindHost]) ||
        session.chatState !== 'idle' || session.cliRunState === 'running' || session.isPreparingTurn || session.isSwitchingProject ||
        session.pendingStop || session.pendingQueuedMessageId || session.pendingCliInputs?.length ||
        !approvalConnectionReady(session) || hasPendingPermissionRequests(session) ||
        getSessionWorkspaceState(listedSession) !== 'available') return false
    if (stripAgentTeamRequest(message.content).requested &&
        (runtime || listedSession?.agentProfile === 'lean' || !useSettingsStore.getState().agentTeamsEnabled)) return false
  }
  if (message.cliRefusal || message.firstSend || message.interruptedCli) return !runtime && !hasPendingPermissionRequests(session)
  if (message.delivery && !runtime) return false
  return !runtime || session.chatState === 'idle' || !hasPendingPermissionRequests(session)
}

function canSendQueueEntry(sessionId: string, session: PerSessionState, message: QueuedUserMessage) {
  const listed = message.recoveredFromRewind
    ? useSessionStore.getState().sessions.find(row => row.id === sessionId)
    : undefined
  return canSendQueuedUserMessage(session, message, listed)
}

function stopApprovals(session: PerSessionState) {
  return [...listPendingPermissions(session), ...Object.values(getPendingComputerUsePermissionRecord(session))]
}

export function lastTranscriptUserMessageId(session: PerSessionState): string | undefined {
  const last = session.messages.findLast(row => row.type === 'user_text' && !row.pending && !row.optimisticQueued)
  return last?.type === 'user_text' ? last.transcriptMessageId : undefined
}

function getChatStateAfterPermissionResolution(
  session: PerSessionState,
  hasRemainingPermissions: boolean,
  allowed: boolean | undefined,
): ChatState {
  if (hasRemainingPermissions) return 'permission_pending'
  if (allowed === true) return 'tool_executing'
  if (allowed === false) return 'idle'
  return session.chatState === 'permission_pending' ? 'thinking' : session.chatState
}

export function listPendingPermissions(
  session: Pick<PerSessionState, 'pendingPermission' | 'pendingPermissions'> | undefined,
): PendingPermission[] {
  return session ? Object.values(getPendingPermissionRecord(session)) : []
}

/**
 * Whether this session is blocked on an AskUserQuestion the user has to answer.
 * The composer and the question card both read this: while it is true, the card
 * is the only way forward, because nothing else can reach the model until the
 * tool call resolves.
 */
export function hasPendingAskUserQuestion(
  session: Pick<PerSessionState, 'pendingPermission' | 'pendingPermissions'> | undefined,
): boolean {
  return listPendingPermissions(session)
    .some((permission) => permission.toolName === 'AskUserQuestion')
}

export function getPendingPermission(
  session: Pick<PerSessionState, 'pendingPermission' | 'pendingPermissions'> | undefined,
  requestId: string,
): PendingPermission | undefined {
  if (!session) return undefined
  return session.pendingPermissions?.[requestId] ?? (
    session.pendingPermission?.requestId === requestId
      ? session.pendingPermission
      : undefined
  )
}

const projectedRuntimeTools = new Set(['RuntimeTool', 'Edit', 'Write', 'Bash', 'Read', 'Agent'])
const noRuntimeChoices = { runtime: true, allow: false, deny: false, alwaysLabel: null, question: false }

function isRuntimePermission(request: PendingPermission) {
  if (request.runtimeApproval !== undefined || request.toolName === 'RuntimeTool') return true
  // Legacy inline questions can also have a short runtime: prefix without a turn.
  return request.toolName === 'AskUserQuestion'
    ? /^runtime:[^:]+:/.test(request.requestId)
    : request.requestId.startsWith('runtime:')
}

export function getRuntimeApproval(session: PerSessionState | undefined, requestId: string) {
  const offer = session?.runtimeApprovals?.[requestId]
  if (session?.runtimeSnapshot && session.runtimeSnapshot.runId !== offer?.runId) return
  return offer
}

/** The renderer and the send path must agree even while a replacement card is in flight. */
export function permissionChoices(request: PendingPermission, offer?: RuntimeApproval) {
  if (!isRuntimePermission(request)) {
    return { runtime: false, allow: true, deny: true, alwaysLabel: request.allowAlwaysLabel, question: request.toolName === 'AskUserQuestion' }
  }
  if (!offer || request.runtimeApproval !== offer || offer.requestId !== request.requestId ||
      request.requestInstanceId !== undefined || (offer.toolUseId && offer.toolUseId !== request.toolUseId)) return noRuntimeChoices
  if (offer.kind === 'user-input') {
    return { ...noRuntimeChoices, question: request.toolName === 'AskUserQuestion' && offer.allow && offer.deny }
  }
  if (!projectedRuntimeTools.has(request.toolName)) return noRuntimeChoices
  const label = typeof request.allowAlwaysLabel === 'string' ? request.allowAlwaysLabel.trim() : ''
  return {
    runtime: true, allow: offer.allow, deny: offer.deny, question: false,
    alwaysLabel: label && label === offer.alwaysLabel ? label : null,
  }
}

function acceptsRuntimeDecision(
  request: PendingPermission,
  offer: RuntimeApproval | undefined,
  allowed: boolean,
  options: Parameters<ChatStore['respondToPermission']>[3],
) {
  if (typeof allowed !== 'boolean' || options?.permissionUpdates?.length || options?.runtimeOverride || options?.denyMessage) return false
  const choices = permissionChoices(request, offer)
  if (choices.question && allowed) {
    const answers = options?.updatedInput?.answers
    const input = request.input as { questionImages?: boolean } | null
    return options?.rule === undefined && !!answers && typeof answers === 'object' && !Array.isArray(answers) &&
      Object.keys(answers).length > 0 && (!options?.attachments?.length || input?.questionImages === true)
  }
  if (options?.updatedInput || options?.attachments?.length) return false
  if (options?.rule !== undefined) return options.rule === 'always' && allowed && !!choices.alwaysLabel
  return allowed ? choices.allow : choices.deny || choices.question
}

function filterRuntimeApprovals(session: PerSessionState, keep: (offer: RuntimeOffer) => boolean) {
  if (!session.runtimeApprovals) return {}
  return { runtimeApprovals: Object.fromEntries(Object.entries(session.runtimeApprovals).filter(([, offer]) => keep(offer))) }
}

function retireRuntimeApprovals(session: PerSessionState, expired: (offer: RuntimeOffer) => boolean = () => true) {
  if (!session.runtimeApprovals) return {}
  const retired = Object.values(session.runtimeApprovals).filter(expired)
  if (!retired.length) return {}
  return {
    ...filterRuntimeApprovals(session, offer => !expired(offer)),
    ...retirePermissionInstances(session, retired),
  }
}

function permissionInstanceKey(request: Pick<PendingPermission, 'requestId' | 'requestInstanceId'>) {
  if (request.requestInstanceId) return JSON.stringify([request.requestId, request.requestInstanceId])
  // Runtime IDs already include the turn and are never reused by the driver.
  if (/^runtime:[^:]+:/.test(request.requestId)) return request.requestId
}

// Match the native handoff window. Only tagged instances can be distinguished
// from a legitimate reuse of a legacy request id.
const MAX_RETIRED_PERMISSION_INSTANCES = 256

function retirePermissionInstances(session: PerSessionState, requests: Pick<PendingPermission, 'requestId' | 'requestInstanceId'>[]) {
  const keys = requests.flatMap(request => permissionInstanceKey(request) ?? [])
    .filter(key => !session.retiredPermissionInstances?.includes(key))
  if (!keys.length) return {}
  const retired = [...(session.retiredPermissionInstances ?? []), ...keys]
  return { retiredPermissionInstances: retired.slice(-MAX_RETIRED_PERMISSION_INSTANCES) }
}

export function permissionSource(request: Pick<PendingPermission, 'agentId' | 'displayName' | 'requestId'>): string | undefined {
  const name = request.displayName?.trim()
  if (!name) return request.agentId
  if (name === request.agentId) return name
  return `${name} · ${request.agentId ?? request.requestId}`
}

/**
 * What the user had filled into an AskUserQuestion card, kept so switching tabs
 * (which unmounts the whole session page) or scrolling the card out of the
 * virtualized window does not throw the answers away.
 *
 * Deliberately a top-level store slice rather than part of `PerSessionState`:
 * MessageList and ChatInput both subscribe to the whole session object, so a
 * write there would re-render the message list on every keystroke.
 */
export type AskUserQuestionDraft = {
  activeTab: number
  selections: Record<number, string[]>
  freeTexts: Record<number, string>
  images?: Record<number, ComposerAttachment[]>
  pendingAction?: 'answer' | 'handoff'
  /**
   * Terminal states only this renderer knows about. The server records neither,
   * so without them a remount would resurrect an answerable form — and let the
   * same answer be delivered twice.
   */
  sentAsMessage?: boolean
  handedOff?: boolean
}

type ChatStore = {
  applyBoundedUpdate: (update: (state: ChatStore) => Partial<ChatStore>) => void
  /** Test-only: register fixture rows as durable so eviction can exercise them. */
  markHistoryRowsDurable: (sessionId: string, rows: UIMessage[]) => void
  sessions: Record<string, PerSessionState>
  /** Session → question key (tool id until bound to a request) → in-memory draft. */
  askUserQuestionDrafts: Record<string, Record<string, AskUserQuestionDraft>>

  setAskUserQuestionDraft: (
    sessionId: string,
    toolUseId: string,
    draft: AskUserQuestionDraft,
  ) => void
  clearAskUserQuestionDraft: (sessionId: string, toolUseId: string) => void
  getSession: (sessionId: string) => PerSessionState
  connectToSession: (
    sessionId: string,
    options?: {
      prewarm?: boolean
      applyRuntimeSelection?: boolean
      engine?: 'antigravity'
      minimalBootstrap?: boolean
    },
  ) => void
  /**
   * Closes the session's socket. `keepTranscript` keeps the cached
   * conversation (marked disconnected) for a session that is still open but
   * off screen, so coming back to it redraws at once and only backfills.
   */
  disconnectSession: (sessionId: string, options?: { keepTranscript?: boolean }) => void
  invalidatePhoneSession: (sessionId: string, state: 'pending' | 'changed') => Promise<void>
  sendMessage: (
    sessionId: string,
    content: string,
    attachments?: AttachmentRef[],
    options?: {
      nativeDraft?: string
      selectedCommand?: PromptCommandSelection
      ultracode?: boolean
      expertise?: ExpertiseSelection
      /** An explicit undefined means the edit was budgeted without directed receipts. */
      preparedCliInput?: PreparedCliInput
      sessionReferences?: Array<{ sessionId: string }>
      displayContent?: string
      displayAttachments?: AttachmentRef[]
      hideDisplayContent?: boolean
      composer?: QueuedUserMessage['composer']
      queuedMessage?: Pick<QueuedUserMessage, 'id' | 'createdAt' | 'firstSend' | 'recoveredFromRewind'>
    },
  ) => void | false
  /** True only when this call sent a response; server acceptance is still pending. */
  respondToPermission: (
    sessionId: string,
    requestId: string,
    allowed: boolean,
    options?: {
      rule?: string
      updatedInput?: Record<string, unknown>
      denyMessage?: string
      permissionUpdates?: PermissionUpdate[]
      attachments?: AttachmentRef[]
      /** Execution-model switch applied together with an ExitPlanMode approval. */
      runtimeOverride?: RuntimeSelection
    },
  ) => boolean
  recordAskUserQuestionActivity: (sessionId: string, requestId: string) => boolean
  respondToComputerUsePermission: (
    sessionId: string,
    requestId: string,
    response: ComputerUsePermissionResponse,
  ) => void
  setSessionRuntime: (sessionId: string, selection: RuntimeSelection) => void
  setSessionCliRuntime: (sessionId: string, runtimeId: ClaudeCodeRuntimeId) => void
  openNativeAgent: (sessionId: string) => void
  openAntigravity: (sessionId: string, modelId?: string) => void
  setAntigravityConfig: (sessionId: string, key: 'model' | 'effort', value: string) => void
  setSessionPermissionMode: (sessionId: string, mode: PermissionMode) => void
  stopGeneration: (sessionId: string, options?: {
    notifyOnFailure?: boolean
    turnId?: StopTarget['turnId']
    team?: StopTarget['team']
    forRewind?: boolean
  }) => boolean
  stopBackgroundTask: (sessionId: string, taskId: string) => boolean
  loadHistory: (
    sessionId: string,
    options?: { mode?: 'terminal-reconnect' },
  ) => Promise<void>
  /** Load the next older page when the server's byte budget cut history short. */
  loadOlderHistory: (sessionId: string) => Promise<void>
  reloadHistory: (
    sessionId: string,
    guard?: {
      messages: UIMessage[]
      backgroundAgentTasks?: Record<string, BackgroundAgentTask>
      rewoundMessageId?: string
      rewindConfirmed?: boolean
    },
    /** Reject errors and skipped/incomplete reloads after a destructive rewind. */
    options?: { requireApplied?: boolean },
  ) => Promise<void>
  queueComposerPrefill: (
    sessionId: string,
    prefill: ComposerPrefill,
    /** Retain an edit after its committed rewind outlives the source tab. */
    options?: { restoreMissingSession?: boolean },
  ) => void
  /**
   * Drop the last prompt when the CLI never acknowledged it and nothing has
   * answered it, so an edited copy can replace it. False — and nothing removed
   * — once the prompt has been confirmed, answered or followed by another turn.
   */
  discardUnconfirmedUserMessage: (sessionId: string, messageId: string) => boolean
  clearComposerPrefill: (sessionId: string, nonce?: number) => void
  queueComposerInsertion: (
    sessionId: string,
    insertion: Omit<ComposerReferenceInsertion, 'nonce'>,
  ) => void
  clearComposerInsertion: (sessionId: string, nonce?: number) => void
  setComposerDraft: (sessionId: string, draft: ComposerDraftState) => void
  setComposerExpertise: (sessionId: string, expertise?: ExpertiseSelection) => void
  clearComposerDraft: (sessionId: string) => void
  setRepositoryLaunchDraft: (sessionId: string, draft: RepositoryLaunchDraftState) => void
  clearRepositoryLaunchDraft: (sessionId: string) => void
  setSwitchingProject: (sessionId: string, switching: boolean) => void
  setPreparingTurn: (sessionId: string, preparing: boolean) => void
  queueUserMessage: (
    sessionId: string,
    message: Omit<QueuedUserMessage, 'id' | 'createdAt'>,
  ) => string
  setQueuedUserMessageEdit: (sessionId: string, messageId: string, edit?: Pick<QueuedMessageEdit, 'text' | 'mentions'>) => void
  updateQueuedUserMessage: (sessionId: string, messageId: string, edit: string | QueuedMessageEdit) => boolean
  removeQueuedUserMessage: (sessionId: string, messageId: string) => void
  sendQueuedUserMessage: (
    sessionId: string,
    messageId: string,
    draft?: Omit<QueuedUserMessage, 'id' | 'createdAt'>,
  ) => boolean
  clearMessages: (sessionId: string) => void
  dismissPromptSuggestion: (sessionId: string) => void
  handleServerMessage: (sessionId: string, msg: ServerMessage) => void
}

const TASK_TOOL_NAMES = new Set(['TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList', 'TodoWrite'])
const TASK_STOP_TOOL_NAMES = new Set(['TaskStop', 'KillShell'])
const pendingTaskToolUseIdsBySession = new Map<string, Set<string>>()
/**
 * What the task bar showed before a live TodoWrite from a stream attempt that
 * has not committed. A `stream_retry` re-sends the whole request, so a write
 * the discarded attempt applied never happened and is put back.
 */
const taskBarBeforeAttemptBySession = new Map<string, CLITaskSnapshot>()
const pendingToolParentUseIdsBySession = new Map<string, Map<string, string>>()
type OwnedTaskRouteRegistration = {
  count: number
  eventIdPrefix?: string
}
type OwnedTaskEventTarget = {
  sessionId: string
  eventIdPrefix?: string
}
const runSessionIdsByOwner = new Map<
  string,
  Map<string, Map<string, OwnedTaskRouteRegistration>>
>()
type OwnedTaskEventSubtype = 'task_started' | 'task_progress' | 'task_notification'
type PendingOwnedTaskEvent = {
  subtype: OwnedTaskEventSubtype
  data: Record<string, unknown>
}
const pendingOwnedTaskEvents = new Map<string, Map<string, PendingOwnedTaskEvent[]>>()
const MAX_PENDING_OWNED_TASK_EVENTS = 200
type AgentStreamRouteRegistration = {
  count: number
  eventIdPrefix?: string | 'runAgentId'
}
type AgentStreamEventTarget = {
  sessionId: string
  eventIdPrefix?: string
}
const runSessionIdsByStreamAlias = new Map<
  string,
  Map<string, Map<string, AgentStreamRouteRegistration>>
>()
const pendingAgentRunEvents = new Map<string, Extract<ServerMessage, { type: 'agent_run_event' }>[]>()
const activeAgentStreamIdBySession = new Map<string, string>()
const retiredAgentStreamIdsBySession = new Map<string, Set<string>>()
const MAX_PENDING_AGENT_RUN_EVENTS = 1000
const MAX_RETIRED_AGENT_STREAM_IDS = 32

function ownedTaskRouteKey(ownerAgentId: string, ownerScopeId?: string): string {
  return JSON.stringify([ownerScopeId ?? null, ownerAgentId])
}

function agentStreamRouteKey(targetAgentId: string, targetAgentScopeId?: string): string {
  return JSON.stringify([targetAgentScopeId ?? null, targetAgentId])
}

/**
 * Bind an owning runtime agent to the synthetic chat session that renders its
 * transcript. Owner-scoped task events arrive on the parent session socket;
 * this explicit join routes them to the same store surface the run page uses
 * instead of either leaking them into main or silently throwing them away.
 */
export function registerAgentRunSession(
  sourceSessionId: string,
  runSessionId: string,
  ownerAliases: Array<string | null | undefined>,
  options: {
    ownerScopeId?: string
    eventIdPrefix?: string
    streamScopeId?: string
    streamEventIdPrefix?: string | 'runAgentId'
  } = {},
): () => void {
  const aliases = [...new Set(ownerAliases
    .map((alias) => alias?.trim())
    .filter((alias): alias is string => Boolean(alias)))]
  if (aliases.length === 0) return () => undefined

  const byOwner = runSessionIdsByOwner.get(sourceSessionId) ??
    new Map<string, Map<string, OwnedTaskRouteRegistration>>()
  for (const alias of aliases) {
    const routeKey = ownedTaskRouteKey(alias, options.ownerScopeId)
    const sessions = byOwner.get(routeKey) ?? new Map<string, OwnedTaskRouteRegistration>()
    const existing = sessions.get(runSessionId)
    sessions.set(runSessionId, {
      count: (existing?.count ?? 0) + 1,
      ...(options.eventIdPrefix
        ? { eventIdPrefix: options.eventIdPrefix }
        : existing?.eventIdPrefix
          ? { eventIdPrefix: existing.eventIdPrefix }
          : {}),
    })
    byOwner.set(routeKey, sessions)
  }
  runSessionIdsByOwner.set(sourceSessionId, byOwner)

  const byStreamAlias = runSessionIdsByStreamAlias.get(sourceSessionId) ??
    new Map<string, Map<string, AgentStreamRouteRegistration>>()
  for (const alias of aliases) {
    const routeKey = agentStreamRouteKey(alias, options.streamScopeId)
    const sessions = byStreamAlias.get(routeKey) ?? new Map<string, AgentStreamRouteRegistration>()
    const existing = sessions.get(runSessionId)
    sessions.set(runSessionId, {
      count: (existing?.count ?? 0) + 1,
      ...(options.streamEventIdPrefix
        ? { eventIdPrefix: options.streamEventIdPrefix }
        : existing?.eventIdPrefix
          ? { eventIdPrefix: existing.eventIdPrefix }
          : {}),
    })
    byStreamAlias.set(routeKey, sessions)
  }
  runSessionIdsByStreamAlias.set(sourceSessionId, byStreamAlias)

  // A run page learns its concrete agent id from the first API response, but
  // lifecycle events can beat that response. Replay the bounded owner queue as
  // soon as the explicit join exists so fast workflows do not disappear.
  const pendingByOwner = pendingOwnedTaskEvents.get(sourceSessionId)
  const routeKeys = aliases.map(alias => ownedTaskRouteKey(alias, options.ownerScopeId))
  const pending = routeKeys.flatMap((routeKey) => pendingByOwner?.get(routeKey) ?? [])
  for (const routeKey of routeKeys) pendingByOwner?.delete(routeKey)
  if (pendingByOwner?.size === 0) pendingOwnedTaskEvents.delete(sourceSessionId)
  for (const event of pending) {
    useChatStore.getState().handleServerMessage(sourceSessionId, {
      type: 'system_notification',
      subtype: event.subtype,
      data: event.data,
    })
  }

  replayPendingAgentRunEvents(sourceSessionId)

  return () => {
    const current = runSessionIdsByOwner.get(sourceSessionId)
    if (current) {
      for (const alias of aliases) {
        const routeKey = ownedTaskRouteKey(alias, options.ownerScopeId)
        const sessions = current.get(routeKey)
        const registration = sessions?.get(runSessionId)
        if (registration && registration.count > 1) {
          sessions?.set(runSessionId, { ...registration, count: registration.count - 1 })
        } else {
          sessions?.delete(runSessionId)
        }
        if (sessions?.size === 0) current.delete(routeKey)
      }
      if (current.size === 0) runSessionIdsByOwner.delete(sourceSessionId)
    }

    const currentStreams = runSessionIdsByStreamAlias.get(sourceSessionId)
    if (!currentStreams) return
    for (const alias of aliases) {
      const routeKey = agentStreamRouteKey(alias, options.streamScopeId)
      const sessions = currentStreams.get(routeKey)
      const registration = sessions?.get(runSessionId)
      if (registration && registration.count > 1) {
        sessions?.set(runSessionId, { ...registration, count: registration.count - 1 })
      } else {
        sessions?.delete(runSessionId)
      }
      if (sessions?.size === 0) currentStreams.delete(routeKey)
    }
    if (currentStreams.size === 0) runSessionIdsByStreamAlias.delete(sourceSessionId)
  }
}

function agentStreamTargets(
  sourceSessionId: string,
  event: Extract<ServerMessage, { type: 'agent_run_event' }>,
): AgentStreamEventTarget[] {
  const registrations = runSessionIdsByStreamAlias
    .get(sourceSessionId)
    ?.get(agentStreamRouteKey(event.targetAgentId, event.targetAgentScopeId))
  if (!registrations) return []
  return [...registrations].map(([sessionId, registration]) => ({
    sessionId,
    ...(registration.eventIdPrefix
      ? {
          eventIdPrefix: registration.eventIdPrefix === 'runAgentId'
            ? event.runAgentId
            : registration.eventIdPrefix,
        }
      : {}),
  }))
}

function prefixAgentStreamId(prefix: string, value: string): string {
  return value.startsWith(`${prefix}/`) ? value : `${prefix}/${value}`
}

function projectAgentRunStreamEvent(
  event: Extract<ServerMessage, { type: 'agent_run_event' }>['event'],
  eventIdPrefix: string | undefined,
): Extract<ServerMessage, { type: 'agent_run_event' }>['event'] {
  if (!eventIdPrefix) return event
  if (event.type === 'content_delta' && event.toolUseId) {
    return { ...event, toolUseId: prefixAgentStreamId(eventIdPrefix, event.toolUseId) }
  }
  if (event.type === 'content_start' && event.toolUseId) {
    return {
      ...event,
      toolUseId: prefixAgentStreamId(eventIdPrefix, event.toolUseId),
      ...(event.parentToolUseId
        ? { parentToolUseId: prefixAgentStreamId(eventIdPrefix, event.parentToolUseId) }
        : {}),
    }
  }
  if (event.type === 'tool_use_complete' || event.type === 'tool_result') {
    return {
      ...event,
      toolUseId: prefixAgentStreamId(eventIdPrefix, event.toolUseId),
      ...(event.parentToolUseId
        ? { parentToolUseId: prefixAgentStreamId(eventIdPrefix, event.parentToolUseId) }
        : {}),
    }
  }
  return event
}

function retireAgentStream(sessionId: string, streamId: string): void {
  const retired = retiredAgentStreamIdsBySession.get(sessionId) ?? new Set<string>()
  retired.add(streamId)
  while (retired.size > MAX_RETIRED_AGENT_STREAM_IDS) {
    const oldest = retired.values().next().value
    if (!oldest) break
    retired.delete(oldest)
  }
  retiredAgentStreamIdsBySession.set(sessionId, retired)
}

function advanceAgentStreamRevision(sessionId: string): void {
  useChatStore.getState().applyBoundedUpdate((state) => ({
    sessions: {
      ...state.sessions,
      [sessionId]: {
        ...(state.sessions[sessionId] ?? createDefaultSessionState(sessionId)),
        agentStreamRevision: (state.sessions[sessionId]?.agentStreamRevision ?? 0) + 1,
      },
    },
  }))
}

/** Settle a durable terminal only if its read still describes this stream. */
export function settleAgentRunSession(sessionId: string, requestedStreamRevision: number): void {
  const session = useChatStore.getState().sessions[sessionId]
  if (!session || (session.agentStreamRevision ?? 0) !== requestedStreamRevision) return

  const streamId = activeAgentStreamIdBySession.get(sessionId)
  if (streamId) retireAgentStream(sessionId, streamId)
  activeAgentStreamIdBySession.delete(sessionId)
  clearPendingToolInputDelta(sessionId)
  clearPendingTaskToolUseIds(sessionId)
  clearPendingToolParentUseIds(sessionId)
  // Reuse the live idle boundary to drain buffered text, stop the elapsed
  // timer, clear retry/fallback activity and settle the tab's running marker.
  useChatStore.getState().handleServerMessage(sessionId, { type: 'status', state: 'idle' })
}

function dispatchAgentRunEvent(
  sourceSessionId: string,
  event: Extract<ServerMessage, { type: 'agent_run_event' }>,
): boolean {
  const targets = agentStreamTargets(sourceSessionId, event)
  if (targets.length === 0) return false
  for (const target of targets) {
    const isTerminal = event.event.type === 'error' ||
      (event.event.type === 'status' && event.event.state === 'idle')
    const retired = retiredAgentStreamIdsBySession.get(target.sessionId)
    if (retired?.has(event.streamId)) continue

    const activeStreamId = activeAgentStreamIdBySession.get(target.sessionId)
    if (isTerminal) {
      // A foreground run can be superseded by its background continuation.
      // Its delayed terminal must not settle the newer stream.
      if (activeStreamId && activeStreamId !== event.streamId) {
        retireAgentStream(target.sessionId, event.streamId)
        continue
      }
      activeAgentStreamIdBySession.delete(target.sessionId)
      retireAgentStream(target.sessionId, event.streamId)
      if (activeStreamId === event.streamId) advanceAgentStreamRevision(target.sessionId)
    } else if (activeStreamId !== event.streamId) {
      if (activeStreamId) {
        retireAgentStream(target.sessionId, activeStreamId)
        useChatStore.getState().handleServerMessage(target.sessionId, {
          type: 'streaming_fallback',
          cause: 'stream_retry',
        })
      }
      activeAgentStreamIdBySession.set(target.sessionId, event.streamId)
      advanceAgentStreamRevision(target.sessionId)
    }
    useChatStore.getState().handleServerMessage(
      target.sessionId,
      projectAgentRunStreamEvent(event.event, target.eventIdPrefix),
    )
  }
  return true
}

function replayPendingAgentRunEvents(sourceSessionId: string): void {
  const pending = pendingAgentRunEvents.get(sourceSessionId)
  if (!pending?.length) return
  const remaining = pending.filter(event => !dispatchAgentRunEvent(sourceSessionId, event))
  if (remaining.length > 0) pendingAgentRunEvents.set(sourceSessionId, remaining)
  else pendingAgentRunEvents.delete(sourceSessionId)
}

function bufferAgentRunEvent(
  sourceSessionId: string,
  event: Extract<ServerMessage, { type: 'agent_run_event' }>,
): void {
  const pending = pendingAgentRunEvents.get(sourceSessionId) ?? []
  const isTerminal = event.event.type === 'error' ||
    (event.event.type === 'status' && event.event.state === 'idle')
  if (isTerminal) {
    const remaining = pending.filter(candidate => !(
      candidate.streamId === event.streamId &&
      candidate.targetAgentId === event.targetAgentId &&
      candidate.targetAgentScopeId === event.targetAgentScopeId
    ))
    if (remaining.length > 0) pendingAgentRunEvents.set(sourceSessionId, remaining)
    else pendingAgentRunEvents.delete(sourceSessionId)
    return
  }
  pending.push(event)
  if (pending.length > MAX_PENDING_AGENT_RUN_EVENTS) {
    pending.splice(0, pending.length - MAX_PENDING_AGENT_RUN_EVENTS)
  }
  pendingAgentRunEvents.set(sourceSessionId, pending)
}

function taskEventTargets(
  sourceSessionId: string,
  data: Record<string, unknown>,
): OwnedTaskEventTarget[] {
  const ownerAgentId = readNonEmptyString(data, 'owner_agent_id', 'ownerAgentId')
  if (!ownerAgentId) return [{ sessionId: sourceSessionId }]
  const ownerScopeId = readNonEmptyString(data, 'owner_scope_id', 'ownerScopeId')
  return [...(
    runSessionIdsByOwner.get(sourceSessionId)?.get(
      ownedTaskRouteKey(ownerAgentId, ownerScopeId),
    ) ?? new Map<string, OwnedTaskRouteRegistration>()
  )].map(([sessionId, registration]) => ({
    sessionId,
    ...(registration.eventIdPrefix
      ? { eventIdPrefix: registration.eventIdPrefix }
      : {}),
  }))
}

function projectOwnedTaskEventData(
  data: Record<string, unknown>,
  eventIdPrefix: string | undefined,
): Record<string, unknown> {
  if (!eventIdPrefix) return data
  const projected = { ...data }
  for (const key of ['task_id', 'taskId', 'tool_use_id', 'toolUseId'] as const) {
    const value = projected[key]
    if (typeof value !== 'string' || !value.trim()) continue
    projected[key] = value.startsWith(`${eventIdPrefix}/`)
      ? value
      : `${eventIdPrefix}/${value}`
  }
  return projected
}

function bufferUnroutedOwnedTaskEvent(
  sourceSessionId: string,
  subtype: OwnedTaskEventSubtype,
  data: Record<string, unknown>,
): void {
  const ownerAgentId = readNonEmptyString(data, 'owner_agent_id', 'ownerAgentId')
  if (!ownerAgentId) return
  const ownerScopeId = readNonEmptyString(data, 'owner_scope_id', 'ownerScopeId')
  const routeKey = ownedTaskRouteKey(ownerAgentId, ownerScopeId)
  const byOwner = pendingOwnedTaskEvents.get(sourceSessionId) ?? new Map<string, PendingOwnedTaskEvent[]>()
  const events = byOwner.get(routeKey) ?? []
  events.push({ subtype, data: { ...data } })
  if (events.length > MAX_PENDING_OWNED_TASK_EVENTS) {
    events.splice(0, events.length - MAX_PENDING_OWNED_TASK_EVENTS)
  }
  byOwner.set(routeKey, events)
  pendingOwnedTaskEvents.set(sourceSessionId, byOwner)
}

function teamLifecycleIdentity(
  incarnationId: string | undefined,
  createdAt: number | undefined,
): { incarnationId?: string; createdAt?: number } | undefined {
  if (!incarnationId && createdAt === undefined) return undefined
  return {
    ...(incarnationId ? { incarnationId } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
  }
}

function addPendingTaskToolUseId(sessionId: string, toolUseId: string): void {
  const ids = pendingTaskToolUseIdsBySession.get(sessionId) ?? new Set<string>()
  ids.add(toolUseId)
  pendingTaskToolUseIdsBySession.set(sessionId, ids)
}

function consumePendingTaskToolUseId(sessionId: string, toolUseId: string): boolean {
  const ids = pendingTaskToolUseIdsBySession.get(sessionId)
  if (!ids?.has(toolUseId)) return false
  ids.delete(toolUseId)
  if (ids.size === 0) pendingTaskToolUseIdsBySession.delete(sessionId)
  return true
}

function clearPendingTaskToolUseIds(sessionId: string): void {
  pendingTaskToolUseIdsBySession.delete(sessionId)
  taskBarBeforeAttemptBySession.delete(sessionId)
}

function consumeAllPendingTaskToolUseIds(sessionId: string): boolean {
  const hasPendingTaskTools =
    (pendingTaskToolUseIdsBySession.get(sessionId)?.size ?? 0) > 0
  pendingTaskToolUseIdsBySession.delete(sessionId)
  taskBarBeforeAttemptBySession.delete(sessionId)
  return hasPendingTaskTools
}

/** Remember the task bar once, before the attempt's first live TodoWrite changes it. */
function rememberTaskBarBeforeAttempt(sessionId: string): void {
  if (taskBarBeforeAttemptBySession.has(sessionId)) return
  const taskStore = useCLITaskStore.getState()
  if (taskStore.sessionId !== sessionId) return
  taskBarBeforeAttemptBySession.set(sessionId, {
    sessionId,
    tasks: taskStore.tasks,
    completedAndDismissed: taskStore.completedAndDismissed,
    dismissedCompletionKey: taskStore.dismissedCompletionKey,
  })
}

function rememberPendingToolParentUseId(
  sessionId: string,
  toolUseId: string | null | undefined,
  parentToolUseId: string | undefined,
): void {
  if (!toolUseId || !parentToolUseId) return
  const parentUseIds = pendingToolParentUseIdsBySession.get(sessionId) ?? new Map<string, string>()
  parentUseIds.set(toolUseId, parentToolUseId)
  pendingToolParentUseIdsBySession.set(sessionId, parentUseIds)
}

function consumePendingToolParentUseId(sessionId: string, toolUseId: string): string | undefined {
  const parentUseIds = pendingToolParentUseIdsBySession.get(sessionId)
  if (!parentUseIds) return undefined
  const parentToolUseId = parentUseIds.get(toolUseId)
  parentUseIds.delete(toolUseId)
  if (parentUseIds.size === 0) pendingToolParentUseIdsBySession.delete(sessionId)
  return parentToolUseId
}

function clearPendingToolParentUseIds(sessionId: string): void {
  pendingToolParentUseIdsBySession.delete(sessionId)
}
const AGENT_COMPLETION_NOTIFICATION_PREVIEW_CHARS = 160
const COMPACT_SUMMARY_PREFIX =
  'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.'
const COMPACT_SUMMARY_CUTOFFS = [
  '\n\nIf you need specific details from before compaction',
  '\n\nContinue the conversation from where it left off',
  '\nContinue the conversation from where it left off',
]

let msgCounter = 0
let composerPrefillNonce = 0
const nextId = () => `msg-${++msgCounter}-${Date.now()}`

function errorRow(msg: Extract<ServerMessage, { type: 'error' }>): Extract<UIMessage, { type: 'error' }> {
  return {
    id: nextId(),
    type: 'error',
    message: msg.message,
    code: msg.code,
    ...(msg.businessErrorCode ? { businessErrorCode: msg.businessErrorCode } : {}),
    timestamp: Date.now(),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

// Missing and ambiguous calls differ: a start or whole block can create the
// former, but must never pick a winner among several possible issuers.
function findToolUseMessage(
  session: PerSessionState, toolUseId: string, messageUuid?: string, purpose: 'input' | 'result' = 'input',
): ToolCall | undefined | null {
  const { messages, streamAttemptStartIndex = 0 } = session
  let found: ToolCall | undefined
  const settled = new Set<string>()
  for (let index = messages.length - 1; index >= 0; index--) {
    const row = messages[index]!
    if ((row.type !== 'tool_use' && row.type !== 'tool_result') || row.toolUseId !== toolUseId) continue
    // A new raw stream has no issuer until the buffered assistant arrives.
    // Only retire a previous attempt's call once its own receipt is known.
    if (row.type === 'tool_result') {
      if (!messageUuid && index < streamAttemptStartIndex && row.sourceToolAssistantUUID) {
        settled.add(row.sourceToolAssistantUUID)
      }
      continue
    }
    if (row.permissionRequestId && purpose === 'input') continue
    if (messageUuid && toolIssuerUuid(row) !== messageUuid) continue
    if (row.transcriptMessageId && settled.has(row.transcriptMessageId)) continue
    if (found) return null
    found = row
  }
  return found
}

function upsertToolUseMessage(messages: UIMessage[], existing: ToolCall | undefined, call: ToolCall): UIMessage[] {
  if (!existing) {
    // The SDK can finish streaming after a member's question has arrived.
    // A stream carries no request id and cannot overwrite its approved input.
    if (call.toolName === 'AskUserQuestion' && messages.some(message =>
      message.type === 'tool_use' && message.toolUseId === call.toolUseId && message.permissionRequestId)) return messages
    return [...messages, call]
  }

  const index = messages.indexOf(existing)
  if (index < 0) return messages
  const next = [...messages]
  next[index] = call
  return next
}

function projectPermission(
  messages: UIMessage[], request: PendingPermission, replay: boolean, questionCall?: ToolCall,
): UIMessage[] {
  const { requestId, requestInstanceId, toolName, toolUseId, input, agentId, displayName, description } = request
  const question = toolName === 'AskUserQuestion'
  let index = messages.findIndex(message => message.type === 'permission_request'
    ? message.requestId === requestId
    : message.type === 'tool_use' && message.permissionRequestId === requestId)
  // When cold history omits a card, MessageList renders it from pendingPermissions.
  // Re-appending it on replay would reorder the cards and remount the editor.
  if (replay && index < 0) return messages
  if (index < 0 && question && questionCall) index = messages.indexOf(questionCall)
  const previous = messages[index]
  const source = {
    id: previous?.id ?? nextId(), timestamp: previous?.timestamp ?? Date.now(), toolName, input,
    ...(requestInstanceId && { requestInstanceId }),
    ...(agentId && { agentId }), ...(displayName && { displayName }),
  }
  const row: UIMessage = question
    ? {
        ...source, type: 'tool_use', toolUseId: toolUseId ?? requestId, permissionRequestId: requestId,
        transcriptMessageId: previous?.type === 'tool_use' ? previous.transcriptMessageId : undefined,
        originalToolUseId: previous?.type === 'tool_use' ? previous.originalToolUseId : undefined,
        isPending: false,
      }
    : { ...source, type: 'permission_request', requestId, toolUseId, description }
  if (index < 0) return [...messages, row]
  const next = [...messages]
  next[index] = row
  return next
}

function toolStreamKey(toolUseId: string, messageUuid?: string): string {
  return toolUseId ? JSON.stringify([toolUseId, messageUuid]) : ''
}

function resolvedToolKeys(messages: UIMessage[]) {
  return new Set(messages.flatMap(row => row.type === 'tool_result'
    ? [toolStreamKey(row.toolUseId, row.sourceToolAssistantUUID)] : []))
}

function markPendingToolUseMessagesStopped(messages: UIMessage[]): UIMessage[] {
  const resolved = resolvedToolKeys(messages)
  let changed = false
  const stoppedMessages = messages.map((message) => {
    if (
      message.type !== 'tool_use' ||
      (!message.isPending && resolved.has(toolStreamKey(message.toolUseId, message.transcriptMessageId)))
    ) {
      return message
    }
    changed = true
    return {
      ...message,
      isPending: false,
      status: 'stopped' as const,
    }
  })
  return changed ? stoppedMessages : messages
}

// Streaming throttle for content_delta. Buffers must be per-session because
// multiple desktop tabs can stream at the same time.
const pendingDeltaBySession = new Map<string, string>()
const flushTimerBySession = new Map<string, ReturnType<typeof setTimeout>>()
const pendingToolInputDeltaBySession = new Map<string, Map<string, string>>()
const toolInputFlushTimerBySession = new Map<string, ReturnType<typeof setTimeout>>()

function consumePendingDelta(sessionId: string): string {
  const flushTimer = flushTimerBySession.get(sessionId)
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimerBySession.delete(sessionId)
  }
  const text = pendingDeltaBySession.get(sessionId) ?? ''
  pendingDeltaBySession.delete(sessionId)
  return text
}

function appendPendingDelta(sessionId: string, text: string): void {
  pendingDeltaBySession.set(
    sessionId,
    `${pendingDeltaBySession.get(sessionId) ?? ''}${text}`,
  )
}

function clearPendingDelta(sessionId: string): void {
  const flushTimer = flushTimerBySession.get(sessionId)
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimerBySession.delete(sessionId)
  }
  pendingDeltaBySession.delete(sessionId)
}

function clearPendingToolInputDelta(sessionId: string, key?: string): void {
  const pending = pendingToolInputDeltaBySession.get(sessionId)
  if (key !== undefined && pending) {
    pending.delete(key)
    if (pending.size) return
  }
  clearTimeout(toolInputFlushTimerBySession.get(sessionId))
  toolInputFlushTimerBySession.delete(sessionId)
  pendingToolInputDeltaBySession.delete(sessionId)
}

function isStreamingTool(message: UIMessage): message is ToolCall {
  return message.type === 'tool_use' && message.isPending === true
}

function stopToolInput(messages: UIMessage[]): UIMessage[] {
  return messages.map(row => isStreamingTool(row)
    ? { ...row, isPending: false, status: 'stopped' }
    : row)
}

function legacyToolTarget(sessionId: string, session?: PerSessionState): string | undefined {
  if (!session?.activeToolUseId) return ''
  const active = session.activeToolUseId
  const deltas = pendingToolInputDeltaBySession.get(sessionId)
  // A replayed start over saved history carries no live input yet. A new
  // start (even before its first byte) or a buffered fragment does.
  const ambiguous = session.messages.some(row =>
    isStreamingTool(row) && (row.toolUseId !== active || row.transcriptMessageId !== session.activeToolMessageUuid) &&
    (row.partialInput !== undefined || deltas?.has(toolStreamKey(row.toolUseId, row.transcriptMessageId))))
  return ambiguous ? undefined : active
}

function activeToolAfter(session: PerSessionState, toolUseId: string, messageUuid?: string) {
  if (toolUseId !== session.activeToolUseId || messageUuid !== session.activeToolMessageUuid) return {}
  const remaining = session.messages.find((row): row is ToolCall =>
    isStreamingTool(row) && (row.toolUseId !== toolUseId || row.transcriptMessageId !== messageUuid))
  return remaining
    ? {
        activeToolUseId: remaining.toolUseId,
        activeToolMessageUuid: remaining.transcriptMessageId,
        activeToolName: remaining.toolName,
        streamingToolInput: remaining.partialInput ?? '',
      }
    : EMPTY_TOOL_STREAM
}

function flushToolInput(session: PerSessionState, deltas: Map<string, string>): Partial<PerSessionState> {
  // Legacy hosts can report an unscoped fragment before a tool starts.
  // Count its characters without inventing a tool card.
  let chars = deltas.get('')?.length ?? 0
  let streamingToolInput = session.streamingToolInput
  const messages = session.messages.map((row) => {
    if (!isStreamingTool(row)) return row
    const text = deltas.get(toolStreamKey(row.toolUseId, row.transcriptMessageId))
    if (!text) return row
    const partialInput = (row.partialInput ?? '') + text
    if (row.toolUseId === session.activeToolUseId && row.transcriptMessageId === session.activeToolMessageUuid) {
      streamingToolInput = partialInput
    }
    chars += text.length
    return { ...row, input: buildPartialToolInputPreview(partialInput, row.inputBeforeStream), partialInput }
  })
  if (!chars) return {}
  return { messages, streamingToolInput, streamingResponseChars: session.streamingResponseChars + chars }
}

/**
 * 后台（异步）子 agent 的工具活动会带着 parentToolUseId 冒泡进主消息流，但
 * 渲染层把它们折叠进父 agent 卡片、不在主流单独显示（MessageList 的
 * childToolCallsByParent）。合并流式块时必须跳过这些"隐形"消息去看真正的上一
 * 条主流消息，否则主 agent 一段连续的 thinking / 正文会被它们切成好几块 ——
 * 块之间还什么都不显示（#1108）。
 */
function findStreamMergeTargetIndex(messages: UIMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    const isBubbledChildActivity =
      (message.type === 'tool_use' || message.type === 'tool_result') &&
      Boolean(message.parentToolUseId)
    if (!isBubbledChildActivity) return index
  }
  return -1
}

function appendAssistantTextMessage(
  messages: UIMessage[],
  content: string,
  timestamp: number,
  model?: string,
  transcriptMessageId?: string,
): UIMessage[] {
  const trimmedContent = content.trim()
  if (!trimmedContent) return messages

  const lastIndex = findStreamMergeTargetIndex(messages)
  const last = lastIndex >= 0 ? messages[lastIndex] : undefined
  // Wake/reconnect replay can resend persisted assistant text without a
  // transcript id. Ignore chunks that are already present in the hydrated tail.
  if (
    last?.type === 'assistant_text' &&
    last.transcriptMessageId &&
    !transcriptMessageId &&
    last.content.trim().includes(trimmedContent)
  ) {
    return messages
  }
  // 这里曾经还有一道守卫：扫描整个 messages，只要某条 hydrated 回复与来文逐字相同
  // 就丢弃。它必须去掉 —— 内容相等原理上区分不了「重放」和「模型真的又答了一遍同样
  // 的话」。一轮里出现两次「好的」、两次「完成了」、两次同样的一行命令输出毫不稀奇，
  // 而 mergeRestoredTranscriptMessageIds 会按逐字相同把 transcript id 回填到 live
  // 消息上，于是第一条就成了第二条的毒药。用户眼看着流式输出完的回复会在
  // message_complete 时凭空消失，且没有任何路径能找回来。
  //
  // d39e82b62 试过把扫描限定在当前轮次，被 3a630db11 回退：同轮重复照样丢，而且
  // 尾部只要有一条 user_text 就让守卫彻底失效。换任何扫描边界都不成立。
  //
  // 真正挡住重放的是服务端按 uuid 去重（conversationService.isReplayedSdkMessage，
  // 与这道守卫同一个提交 de52656bb 加入）。那里的容量是 2000 条 uuid，而 de52656bb
  // 记录的最坏情况是 858 条消息重放 31 次 —— 858 < 2000，整个重放窗口都在集合里，
  // 逐条按身份挡掉。上面那道尾部子串守卫保留：它只在尾部仍是那条 hydrated 消息时
  // 才生效，够不到一轮之内被工具调用隔开的重复。
  const canMergeIntoLast =
    last?.type === 'assistant_text' &&
    (
      transcriptMessageId
        ? last.transcriptMessageId === transcriptMessageId
        : !last.transcriptMessageId
    )
  if (canMergeIntoLast) {
    const merged: UIMessage = {
      ...last,
      content: last.content + content,
      ...(model ?? last.model ? { model: model ?? last.model } : {}),
      ...(transcriptMessageId ?? last.transcriptMessageId
        ? { transcriptMessageId: transcriptMessageId ?? last.transcriptMessageId }
        : {}),
    }
    const next = [...messages]
    next[lastIndex] = merged
    return next
  }

  return [
    ...messages,
    {
      id: nextId(),
      type: 'assistant_text',
      content,
      timestamp,
      ...(transcriptMessageId ? { transcriptMessageId } : {}),
      ...(model ? { model } : {}),
    },
  ]
}

function extractCompactSummaryContent(content: unknown): string | null {
  if (typeof content !== 'string') return null
  const trimmed = content.trim()
  if (!trimmed.startsWith(COMPACT_SUMMARY_PREFIX)) return null

  let summary = trimmed.slice(COMPACT_SUMMARY_PREFIX.length).trim()
  for (const marker of COMPACT_SUMMARY_CUTOFFS) {
    const index = summary.indexOf(marker)
    if (index >= 0) {
      summary = summary.slice(0, index).trim()
    }
  }
  return summary || null
}

function compactMetadataFromUnknown(data: unknown): Pick<CompactSummaryMessage, 'trigger' | 'preTokens' | 'messagesSummarized'> {
  if (!data || typeof data !== 'object') return {}
  const record = data as Record<string, unknown>
  const trigger = record.trigger === 'manual' || record.trigger === 'auto'
    ? record.trigger
    : undefined
  const preTokens = typeof record.preTokens === 'number'
    ? record.preTokens
    : typeof record.pre_tokens === 'number'
      ? record.pre_tokens
      : undefined
  const messagesSummarized = typeof record.messagesSummarized === 'number'
    ? record.messagesSummarized
    : typeof record.messages_summarized === 'number'
      ? record.messages_summarized
      : undefined

  return {
    ...(trigger ? { trigger } : {}),
    ...(preTokens !== undefined ? { preTokens } : {}),
    ...(messagesSummarized !== undefined ? { messagesSummarized } : {}),
  }
}

function appendOrUpdateTailCompactSummary(
  messages: UIMessage[],
  update: Partial<Omit<CompactSummaryMessage, 'id' | 'type' | 'timestamp'>>,
  timestamp: number,
): UIMessage[] {
  const existingIndex = messages.length - 1
  const existingMessage = messages[existingIndex]
  if (existingMessage?.type === 'compact_summary') {
    const existing = existingMessage
    const next: CompactSummaryMessage = {
      ...existing,
      ...update,
      title: update.title ?? existing.title,
      timestamp: existing.timestamp,
    }
    // Live progress belongs to a running compaction only; a finished divider
    // must not keep showing how far the summary had streamed.
    if (next.phase !== 'compacting') delete next.outputChars
    return [
      ...messages.slice(0, existingIndex),
      next,
      ...messages.slice(existingIndex + 1),
    ]
  }

  return [
    ...messages,
    {
      id: nextId(),
      type: 'compact_summary',
      title: update.title ?? 'Context compacted',
      ...update,
      timestamp,
    },
  ]
}

function normalizeCompactOutputChars(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined
}

/**
 * Starts or refreshes the tail "compacting" divider from a `status` event.
 * The divider's timestamp is the compaction start, so a status that continues
 * a running compaction updates it in place, while any other tail (including a
 * divider of an already finished compaction) gets a fresh divider. A status
 * without progress keeps the last known count of the running compaction.
 */
function upsertCompactingSummaryFromStatus(
  messages: UIMessage[],
  progress: CompactProgress | undefined,
  timestamp: number,
): UIMessage[] {
  const tail = messages[messages.length - 1]
  const continuing = tail?.type === 'compact_summary' && tail.phase === 'compacting'
  const outputChars = normalizeCompactOutputChars(progress?.outputChars)
    ?? (continuing ? tail.outputChars : undefined)
  const update = {
    title: 'Context compacted',
    phase: 'compacting' as const,
    ...(outputChars !== undefined ? { outputChars } : {}),
  }
  if (continuing) return appendOrUpdateTailCompactSummary(messages, update, timestamp)
  return [
    ...messages,
    {
      id: nextId(),
      type: 'compact_summary',
      ...update,
      timestamp,
    },
  ]
}

function dropTailCompactingCompactSummary(messages: UIMessage[]): UIMessage[] {
  const tail = messages[messages.length - 1]
  if (tail?.type === 'compact_summary' && tail.phase === 'compacting') {
    return messages.slice(0, -1)
  }
  return messages
}

type BackgroundTaskIdentity = Pick<BackgroundAgentTask, 'taskId' | 'toolUseId' | 'workflowRunId'>

// Legacy frames used the tool id as a temporary task id. Once two real tasks
// share the tool, a tool-only frame cannot identify either one.
function confirmedTaskIdsByTool(tasks: BackgroundTaskIdentity[]) {
  const ids = new Map<string, string | null>()
  for (const { taskId, toolUseId } of tasks) {
    if (!toolUseId || taskId === toolUseId) continue
    const previous = ids.get(toolUseId)
    ids.set(toolUseId, previous === undefined || previous === taskId ? taskId : null)
  }
  return ids
}

function resolveLegacyTaskId(toolUseId: string, ids: Map<string, string | null>) {
  const confirmed = ids.get(toolUseId)
  return confirmed === undefined ? toolUseId : confirmed
}

function matchesBackgroundTaskAlias(candidate: BackgroundTaskIdentity, task: BackgroundTaskIdentity) {
  return candidate.taskId === candidate.toolUseId && candidate.toolUseId === task.toolUseId &&
    (!candidate.workflowRunId || !task.workflowRunId || candidate.workflowRunId === task.workflowRunId)
}

function backgroundTaskAlias(tasks: Record<string, BackgroundAgentTask>, task: BackgroundTaskIdentity) {
  const alias = task.toolUseId && tasks[task.toolUseId]
  return alias && matchesBackgroundTaskAlias(alias, task) ? alias : undefined
}

function upsertBackgroundTaskMessage(
  messages: UIMessage[],
  task: BackgroundAgentTask,
  timestamp: number,
): UIMessage[] {
  const isSameTaskMessage = (message: UIMessage) =>
    message.type === 'background_task' &&
    (message.task.taskId === task.taskId ||
      (task.workflowRunId && message.task.workflowRunId === task.workflowRunId) ||
      matchesBackgroundTaskAlias(message.task, task))

  if (isAgentBackgroundTask(task)) {
    // Older clients also inserted agent-only rows. Never discard a shell
    // card when cleaning up those hidden rows for a reused tool.
    return messages.filter(message => !isSameTaskMessage(message) && !(
      message.type === 'background_task' && task.toolUseId &&
      message.task.toolUseId === task.toolUseId && isAgentBackgroundTask(message.task)
    ))
  }

  const existingIndex = messages.findIndex((message) =>
    isSameTaskMessage(message))
  if (existingIndex === -1) {
    return [...messages, {
      id: `background-task-${task.taskId}`,
      type: 'background_task',
      task,
      timestamp,
    }]
  }

  const existingMessage = messages[existingIndex]
  if (existingMessage?.type !== 'background_task') return messages
  const replacement: UIMessage = {
    ...existingMessage,
    task:
      task.workflowRunId &&
      existingMessage.task.workflowRunId === task.workflowRunId &&
      existingMessage.task.taskId !== task.taskId
        ? task
        : { ...existingMessage.task, ...task },
    timestamp: existingMessage.timestamp || timestamp,
  }
  return messages.flatMap((message, index) => {
    if (index === existingIndex) return [replacement]
    return isSameTaskMessage(message) ? [] : [message]
  })
}

function buildBackgroundTaskSessionUpdate(
  session: PerSessionState,
  backgroundAgentTasks: Record<string, BackgroundAgentTask>,
  task: BackgroundAgentTask | undefined,
  timestamp: number,
): Partial<PerSessionState> {
  const messages = task
    ? upsertBackgroundTaskMessage(session.messages, task, timestamp)
    : session.messages

  return {
    backgroundAgentTasks,
    ...(messages !== session.messages ? { messages } : {}),
  }
}

function mergeBackgroundTaskMessages(
  messages: UIMessage[],
  tasks: Record<string, BackgroundAgentTask>,
): UIMessage[] {
  const records = Object.values(tasks)
  const ids = confirmedTaskIdsByTool(records)
  const visible = messages.filter(row => row.type !== 'background_task' ||
    row.task.taskId !== row.task.toolUseId || ids.get(row.task.taskId) !== null)
  const merged = records.reduce(
    (current, task) => upsertBackgroundTaskMessage(current, task, task.updatedAt),
    visible,
  )
  return [...merged].sort((a, b) => a.timestamp - b.timestamp)
}

function isAgentBackgroundTask(task: Pick<BackgroundAgentTask, 'taskType' | 'summary'>): boolean {
  if (task.taskType === 'local_agent' || task.taskType === 'remote_agent' || task.taskType === 'dream') {
    return true
  }
  return /^Agent (?:(?:"[^"]+" )?(completed|was stopped)|(?:"[^"]+" )?failed(?::|$))/.test(
    task.summary ?? '',
  )
}

function isCancellableSubagentTask(task: BackgroundAgentTask): boolean {
  return task.status === 'running' && (
    task.taskType === 'local_agent' || task.taskType === 'remote_agent'
  )
}

function mergeRestoredTerminalGoalEvents(
  messages: UIMessage[],
  restoredMessages: UIMessage[],
): UIMessage[] {
  const existingKeys = new Set(messages
    .filter((message): message is Extract<UIMessage, { type: 'goal_event' }> =>
      message.type === 'goal_event')
    .map((message) => `${message.action}:${message.message ?? ''}:${message.objective ?? ''}`))

  const missingTerminalEvents = restoredMessages.filter((
    message,
  ): message is Extract<UIMessage, { type: 'goal_event' }> =>
    message.type === 'goal_event' &&
    (message.action === 'completed' || message.action === 'cleared') &&
    !existingKeys.has(`${message.action}:${message.message ?? ''}:${message.objective ?? ''}`))

  return missingTerminalEvents.length > 0
    ? [...messages, ...missingTerminalEvents]
    : messages
}

function optimisticPromptBody(message: Pick<Extract<UIMessage, { type: 'user_text' }>,
  'content' | 'modelContent' | 'commandInput' | 'selectedCommand'>) {
  if (message.commandInput) return message.commandInput
  const input = message.modelContent ?? message.content
  if (!message.selectedCommand) return input
  const prompt = extractLeadingFileReferences(input).content
  const selection = matchPromptCommand(prompt, message.selectedCommand)
  return selection ? prompt.slice(selection.contextLength ?? 0) : input
}

function samePromptReferences(
  first: RestoredUserDisplay['sessionReferences'] = [],
  second: RestoredUserDisplay['sessionReferences'] = [],
) {
  return first.length === second.length && first.every((ref, index) => ref.sessionId === second[index]?.sessionId)
}

function matchesRestoredCommand(
  live: Extract<UIMessage, { type: 'user_text' }>,
  restored: Extract<UIMessage, { type: 'user_text' }>,
): boolean {
  if (!restored.commandInput || live.commandInput) return false
  // CLI formatting trims the separator before the arguments. Keep the body comparison strict.
  const input = optimisticPromptBody(live).trim().replace(/^(\/\S+) +/, '$1 ')
  if (input.replace(/\r\n/g, '\n') !== restored.commandInput.replace(/\r\n/g, '\n')) return false
  return !live.sessionReferences || !restored.sessionReferences ||
    samePromptReferences(live.sessionReferences, restored.sessionReferences)
}

/** A replay carries the visible command. Only its own transcript row can supply the rewind text. */
function restoredUserInput(message: UIMessage, restored: UIMessage | undefined) {
  if (message.type !== 'user_text' || restored?.type !== 'user_text') return
  const expertise = !message.expertise && restored.expertise
  const commandInput = matchesRestoredCommand(message, restored) && restored.commandInput
  if (!expertise && !commandInput) return
  return {
    ...(expertise && { expertise }),
    ...(commandInput && { commandInput, modelContent: restored.modelContent }),
    ...(commandInput && restored.selectedCommand && {
      selectedCommand: restored.selectedCommand,
      attachments: message.attachments?.length ? message.attachments : restored.attachments,
    }),
    ...(commandInput && !message.sessionReferences && restored.sessionReferences && {
      sessionReferences: restored.sessionReferences,
    }),
  }
}

function mergeRestoredTranscriptMessageIds(
  messages: UIMessage[],
  restoredMessages: UIMessage[],
  pendingCliInputs: PerSessionState['pendingCliInputs'],
): UIMessage[] {
  const restoredCandidates = restoredMessages.filter((
    message,
  ): message is Extract<UIMessage, { type: 'user_text' | 'assistant_text' }> =>
    (message.type === 'user_text' || message.type === 'assistant_text') &&
    typeof message.transcriptMessageId === 'string' &&
    message.transcriptMessageId.length > 0)

  if (restoredCandidates.length === 0) return messages

  const claimedTranscriptMessageIds = new Set(messages.flatMap((message) => (
    (message.type === 'user_text' || message.type === 'assistant_text') &&
    message.transcriptMessageId
      ? [message.transcriptMessageId]
      : []
  )))
  let restoredCursor = 0
  let currentTurnAssistantTranscriptIds = new Set<string>()
  let changed = false
  const merged = messages.map((message) => {
    if (message.type !== 'user_text' && message.type !== 'assistant_text') {
      return message
    }

    if (message.type === 'user_text') {
      currentTurnAssistantTranscriptIds = new Set<string>()
    }

    if (message.transcriptMessageId) {
      const anchorIndex = restoredCandidates.findIndex((candidate, index) =>
        index >= restoredCursor &&
        candidate.transcriptMessageId === message.transcriptMessageId)
      if (anchorIndex >= 0) restoredCursor = anchorIndex + 1
      if (message.type === 'assistant_text') {
        currentTurnAssistantTranscriptIds.add(message.transcriptMessageId)
      } else {
        const input = restoredUserInput(message, restoredCandidates[anchorIndex])
        if (input) {
          changed = true
          return { ...message, ...input }
        }
      }
      return message
    }

    // A consumed batch retires the draft before its replay. Keep matching the
    // row by SDK id if another window's identical text reaches history first.
    const expectedUuid = message.type === 'user_text'
      ? pendingCliInputs?.find(input => input.id === message.id)?.messageUuid ?? expectedReplayIds.get(message)
      : undefined
    const previousUuids = previousCliReplayIds.get(message)
    let matchIndex = restoredCandidates.findIndex((candidate, index) =>
      index >= restoredCursor &&
      !claimedTranscriptMessageIds.has(candidate.transcriptMessageId!) &&
      candidate.type === message.type &&
      !previousUuids?.has(candidate.transcriptMessageId!) &&
      (!expectedUuid || candidate.transcriptMessageId === expectedUuid) &&
      // A displayed slash line cannot identify the command or its reference choices.
      (candidate.type === 'user_text' && candidate.commandInput
        ? !!expectedUuid && message.type === 'user_text' && matchesRestoredCommand(message, candidate)
        : candidate.content.trim() === message.content.trim()))

    // A repeated reply in the same turn is a replay only when that turn already
    // claimed the matching transcript id. A new user message resets this set, so
    // an identical later turn can still claim its own distinct transcript ids.
    if (matchIndex === -1 && message.type === 'assistant_text') {
      matchIndex = restoredCandidates.findIndex((candidate) =>
        candidate.type === message.type &&
        currentTurnAssistantTranscriptIds.has(candidate.transcriptMessageId!) &&
        candidate.content.trim() === message.content.trim())
    }

    if (matchIndex === -1) return message

    const restored = restoredCandidates[matchIndex]!
    const transcriptMessageId = restored.transcriptMessageId!
    if (!claimedTranscriptMessageIds.has(transcriptMessageId)) {
      restoredCursor = matchIndex + 1
      claimedTranscriptMessageIds.add(transcriptMessageId)
    }
    if (message.type === 'assistant_text') {
      currentTurnAssistantTranscriptIds.add(transcriptMessageId)
    }
    changed = true
    return {
      ...message,
      transcriptMessageId,
      ...(expectedUuid && restoredUserInput(message, restored)),
      ...(expectedUuid && { awaitingReplay: false, optimisticQueued: false }),
    }
  })

  return changed ? merged : messages
}

function dropDuplicateTranscriptTextMessages(messages: UIMessage[]): UIMessage[] {
  const seen = new Set<string>()
  const deduped: UIMessage[] = []
  let changed = false

  for (const message of messages) {
    if (
      (message.type === 'user_text' || message.type === 'assistant_text') &&
      message.transcriptMessageId
    ) {
      const key = `${message.type}:${message.transcriptMessageId}:${message.content.trim()}`
      if (seen.has(key)) {
        changed = true
        continue
      }
      seen.add(key)
    }

    deduped.push(message)
  }

  return changed ? deduped : messages
}

function collapseDuplicateStoppedStatuses(messages: UIMessage[]): UIMessage[] {
  let changed = false
  const collapsed: UIMessage[] = []
  for (const message of messages) {
    const previous = collapsed.at(-1)
    if (message.type === 'system' && message.generationStopped &&
      previous?.type === 'system' && previous.generationStopped) {
      changed = true
      if (message.transcriptMessageId && !previous.transcriptMessageId) {
        collapsed[collapsed.length - 1] = message
      }
      continue
    }
    collapsed.push(message)
  }
  return changed ? collapsed : messages
}

type ParentLinkedToolMessage = Extract<
  UIMessage,
  { type: 'tool_use' | 'tool_result' }
>

type ParentLinkedToolMergeRecord = {
  toolUseId: string
  messageTypes: Set<ParentLinkedToolMessage['type']>
  liveMessages: Partial<
    Record<ParentLinkedToolMessage['type'], ParentLinkedToolMessage>
  >
}

function parentLinkedToolIdentity(message: UIMessage): {
  parentToolUseId: string
  originalToolUseId: string
  messageType: ParentLinkedToolMessage['type']
} | null {
  if (
    (message.type !== 'tool_use' && message.type !== 'tool_result') ||
    !message.parentToolUseId
  ) {
    return null
  }
  return {
    parentToolUseId: message.parentToolUseId,
    originalToolUseId: message.originalToolUseId ?? message.toolUseId,
    messageType: message.type,
  }
}

function mergeRestoredParentToolMessages(
  messages: UIMessage[],
  restoredMessages: UIMessage[],
): UIMessage[] {
  const liveToolUseIds = new Set<string>()
  const recordsByParent = new Map<
    string,
    Map<string, ParentLinkedToolMergeRecord>
  >()

  for (const message of messages) {
    if (message.type === 'tool_use') liveToolUseIds.add(message.toolUseId)
    const identity = parentLinkedToolIdentity(message)
    if (!identity) continue
    const toolMessage = message as ParentLinkedToolMessage

    let parentRecords = recordsByParent.get(identity.parentToolUseId)
    if (!parentRecords) {
      parentRecords = new Map()
      recordsByParent.set(identity.parentToolUseId, parentRecords)
    }
    const existing = parentRecords.get(identity.originalToolUseId)
    if (existing) {
      existing.messageTypes.add(identity.messageType)
      existing.liveMessages[identity.messageType] = toolMessage
    } else {
      parentRecords.set(identity.originalToolUseId, {
        toolUseId: toolMessage.toolUseId,
        messageTypes: new Set([identity.messageType]),
        liveMessages: { [identity.messageType]: toolMessage },
      })
    }
  }

  const insertBefore = new Map<UIMessage, ParentLinkedToolMessage[]>()
  const insertAfter = new Map<UIMessage, ParentLinkedToolMessage[]>()
  const unanchored: ParentLinkedToolMessage[] = []

  for (const restoredMessage of restoredMessages) {
    const identity = parentLinkedToolIdentity(restoredMessage)
    if (!identity || !liveToolUseIds.has(identity.parentToolUseId)) continue

    let parentRecords = recordsByParent.get(identity.parentToolUseId)
    if (!parentRecords) {
      parentRecords = new Map()
      recordsByParent.set(identity.parentToolUseId, parentRecords)
    }
    const existing = parentRecords.get(identity.originalToolUseId)
    if (existing?.messageTypes.has(identity.messageType)) continue

    const restoredToolMessage = restoredMessage as ParentLinkedToolMessage
    const toolUseId = existing?.toolUseId ?? restoredToolMessage.toolUseId
    const recoveredMessage = toolUseId === restoredToolMessage.toolUseId
      ? restoredToolMessage
      : { ...restoredToolMessage, toolUseId }
    const counterpart = identity.messageType === 'tool_use'
      ? existing?.liveMessages.tool_result
      : existing?.liveMessages.tool_use

    if (counterpart) {
      const insertionMap = identity.messageType === 'tool_use'
        ? insertBefore
        : insertAfter
      const additions = insertionMap.get(counterpart) ?? []
      additions.push(recoveredMessage)
      insertionMap.set(counterpart, additions)
    } else {
      unanchored.push(recoveredMessage)
    }

    if (existing) {
      existing.messageTypes.add(identity.messageType)
    } else {
      parentRecords.set(identity.originalToolUseId, {
        toolUseId,
        messageTypes: new Set([identity.messageType]),
        liveMessages: {},
      })
    }
  }

  if (insertBefore.size === 0 && insertAfter.size === 0 && unanchored.length === 0) {
    return messages
  }

  const merged: UIMessage[] = []
  for (const message of messages) {
    merged.push(...(insertBefore.get(message) ?? []))
    merged.push(message)
    merged.push(...(insertAfter.get(message) ?? []))
  }
  merged.push(...unanchored)
  return merged
}

// Only UUID-backed receipts can be reconciled. Restored rows replace their live
// copies, so an unflushed save survives reads only until history confirms it.
const memoryReceiptSources = new WeakMap<UIMessage, 'live' | 'history'>()

function containsRewoundPrompt(messages: UIMessage[], removed: string) {
  return messages.some(message => message.type === 'user_text' &&
    (message.transcriptMessageId === removed || message.id === removed))
}

function historyReadEpoch(session: PerSessionState | undefined, strict = false): number {
  const epoch = session?.historyMutationEpoch ?? 0
  return strict ? epoch : epoch - (session?.memoryReceiptRevision ?? 0)
}

function unchangedExceptForMemoryReceipts(
  messages: UIMessage[],
  baseline: UIMessage[] | undefined,
): boolean {
  if (messages === baseline) return true
  if (!baseline || messages.length <= baseline.length) return false
  // Hydrate transcript ids only if the entire original prefix is untouched.
  return messages.every((row, index) => index < baseline.length
    ? row === baseline[index]
    : memoryReceiptSources.get(row) === 'live')
}

function mergeRestoredMemoryReceipts(messages: UIMessage[], restored: UIMessage[]): UIMessage[] {
  const receipts = restored.filter(row => memoryReceiptSources.get(row) === 'history')
  if (!receipts.length) return messages
  const ids = new Set(receipts.map(row => row.id))
  return [
    ...messages.filter(row => row.type !== 'memory_event' || !ids.has(row.id)),
    ...receipts,
  ]
}

function mergeRestoredHistoryIntoLiveMessages(
  messages: UIMessage[],
  restoredMessages: UIMessage[],
  pendingCliInputs: PerSessionState['pendingCliInputs'],
): UIMessage[] {
  return collapseDuplicateStoppedStatuses(mergeRestoredTerminalGoalEvents(
    mergeRestoredParentToolMessages(
      dropDuplicateTranscriptTextMessages(
        mergeRestoredTranscriptMessageIds(messages, restoredMessages, pendingCliInputs),
      ),
      restoredMessages,
    ),
    restoredMessages,
  ))
}

function nonEmptyHistoryIdentityPart(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

function historyToolKey(message: ParentLinkedToolMessage, type: ParentLinkedToolMessage['type'], issuer?: string) {
  const id = nonEmptyHistoryIdentityPart(message.originalToolUseId) ?? nonEmptyHistoryIdentityPart(message.toolUseId)
  return id && JSON.stringify(['tool', type, nonEmptyHistoryIdentityPart(message.parentToolUseId), id, issuer])
}

function strongHistoryMessageIdentities(message: UIMessage): string[] {
  const identities: string[] = []
  const messageId = nonEmptyHistoryIdentityPart(message.id)
  if (messageId) identities.push(JSON.stringify(['ui', message.type, messageId]))

  if (
    (message.type === 'user_text' || message.type === 'assistant_text') &&
    nonEmptyHistoryIdentityPart(message.transcriptMessageId)
  ) {
    identities.push(JSON.stringify([
      'transcript',
      message.type,
      message.transcriptMessageId!.trim(),
      message.content.trim(),
    ]))
  }

  if (message.type === 'tool_use' && message.permissionRequestId) {
    identities.push(`permission-request:${message.permissionRequestId}`)
  } else if (message.type === 'tool_use' || message.type === 'tool_result') {
    const issuer = message.type === 'tool_use' ? toolIssuerUuid(message) : message.sourceToolAssistantUUID
    const key = historyToolKey(message, message.type, issuer)
    if (key) identities.push(key)
    // Restored blocks also accept a unique legacy live row. A tagged
    // live row must never fall back to a different issuer by tool id.
    if (key && issuer && message.type === 'tool_use' && !message.transcriptMessageId) {
      identities.push(historyToolKey(message, message.type)!)
    }
  }

  if (message.type === 'background_task') {
    const taskId = nonEmptyHistoryIdentityPart(message.task.taskId)
    if (taskId) identities.push(`background-task:${taskId}`)
  }

  // The live notice and its transcript copy name the same finished tasks.
  if (message.type === 'system' && message.backgroundContinueTaskIds?.length) {
    identities.push(JSON.stringify(['background-continue', [...message.backgroundContinueTaskIds].sort()]))
  }

  if (message.type === 'permission_request') {
    const requestId = nonEmptyHistoryIdentityPart(message.requestId)
    if (requestId) identities.push(`permission-request:${requestId}`)
  }

  return identities
}

function rebaseStreamAttemptStartIndex(
  previousMessages: UIMessage[],
  messages: UIMessage[],
  startIndex: number | undefined,
): number | undefined {
  if (startIndex === undefined) return undefined
  // Cold hydration prepends durable rows and can replace a live tool's UI id.
  // Find the surviving attempt by unique identity so retry cleanup cannot
  // mistake recovered history for output from the failed stream attempt.
  const attemptIdentities = new Set(
    previousMessages.slice(startIndex).flatMap(strongHistoryMessageIdentities),
  )
  const matchingIndexes = new Map<string, number | null>()
  for (const [index, message] of messages.entries()) {
    for (const identity of strongHistoryMessageIdentities(message)) {
      if (!attemptIdentities.has(identity)) continue
      matchingIndexes.set(identity, matchingIndexes.has(identity) ? null : index)
    }
  }
  // With no surviving attempt rows, all restored rows precede future deltas.
  let rebasedIndex = messages.length
  for (const index of matchingIndexes.values()) {
    if (index !== null) rebasedIndex = Math.min(rebasedIndex, index)
  }
  return rebasedIndex
}

function didToolFieldChangeAfterRestoredBaseline<K extends keyof ToolCall>(
  liveMessage: ToolCall,
  previousRestoredMessage: ToolCall | undefined,
  field: K,
): boolean {
  return !previousRestoredMessage ||
    !Object.is(liveMessage[field], previousRestoredMessage[field])
}

function mergePendingToolInputDelta(
  restoredInput: unknown,
  previousRestoredInput: unknown,
  liveInput: unknown,
): unknown {
  if (
    !isRecord(restoredInput) ||
    !isRecord(previousRestoredInput) ||
    !isRecord(liveInput)
  ) {
    return liveInput === undefined ? restoredInput : liveInput
  }

  const merged = { ...restoredInput }
  const keys = new Set([
    ...Object.keys(previousRestoredInput),
    ...Object.keys(liveInput),
  ])
  for (const key of keys) {
    if (Object.is(previousRestoredInput[key], liveInput[key])) continue
    if (Object.prototype.hasOwnProperty.call(liveInput, key)) {
      merged[key] = liveInput[key]
    } else {
      delete merged[key]
    }
  }
  return merged
}

function mergeToolInputAfterRestoredBaseline(
  restoredMessage: ToolCall,
  liveMessage: ToolCall,
  previousRestoredMessage: ToolCall | undefined,
  liveInputChanged: boolean,
  livePartialInputChanged: boolean,
): unknown {
  if (!previousRestoredMessage) {
    if (
      liveMessage.isPending &&
      isRecord(restoredMessage.input) &&
      isRecord(liveMessage.input)
    ) {
      return { ...restoredMessage.input, ...liveMessage.input }
    }
    return liveMessage.input === undefined
      ? restoredMessage.input
      : liveMessage.input
  }

  // A non-stopped terminal row came from an authoritative complete/permission
  // event. Its input is newer even if the producer inherited a stale preview.
  if (
    liveMessage.isPending === false &&
    liveMessage.status !== 'stopped' &&
    liveInputChanged &&
    liveMessage.input !== undefined
  ) {
    return liveMessage.input
  }

  // A partial preview copies untouched keys from L1. Rebuild it over L2 so
  // only fields present in the live JSON fragment can outrank newer durable
  // values; an empty content_start preview carries no payload delta at all.
  if (livePartialInputChanged && liveMessage.partialInput !== undefined) {
    return liveMessage.partialInput.trim()
      ? buildPartialToolInputPreview(liveMessage.partialInput, restoredMessage.input)
      : restoredMessage.input
  }
  if (!liveInputChanged) return restoredMessage.input
  if (liveMessage.input === undefined) return restoredMessage.input
  return liveMessage.isPending
    ? mergePendingToolInputDelta(
        restoredMessage.input,
        previousRestoredMessage.input,
        liveMessage.input,
      )
    : liveMessage.input
}

function overlayLiveHistoryMessage(
  restoredMessage: UIMessage,
  liveMessage: UIMessage,
  previousRestoredMessage?: UIMessage,
): UIMessage {
  if (restoredMessage.type === 'tool_use' && liveMessage.type === 'tool_use') {
    const previousRestoredTool = previousRestoredMessage?.type === 'tool_use'
      ? previousRestoredMessage
      : undefined
    const liveToolNameChanged = didToolFieldChangeAfterRestoredBaseline(
      liveMessage,
      previousRestoredTool,
      'toolName',
    )
    const liveToolName = liveToolNameChanged ? liveMessage.toolName.trim() : ''
    const liveInputChanged = didToolFieldChangeAfterRestoredBaseline(
      liveMessage,
      previousRestoredTool,
      'input',
    )
    const livePartialInputChanged = didToolFieldChangeAfterRestoredBaseline(
      liveMessage,
      previousRestoredTool,
      'partialInput',
    )
    const input = mergeToolInputAfterRestoredBaseline(
      restoredMessage,
      liveMessage,
      previousRestoredTool,
      liveInputChanged,
      livePartialInputChanged,
    )
    const isPendingChanged = didToolFieldChangeAfterRestoredBaseline(
      liveMessage,
      previousRestoredTool,
      'isPending',
    )
    const statusChanged = didToolFieldChangeAfterRestoredBaseline(
      liveMessage,
      previousRestoredTool,
      'status',
    )
    const mergedIsPending = previousRestoredTool && !isPendingChanged
      ? restoredMessage.isPending
      : liveMessage.isPending ?? restoredMessage.isPending
    const status = previousRestoredTool
      ? statusChanged
        ? liveMessage.status
        : restoredMessage.status
      : liveMessage.status ?? restoredMessage.status
    const isPending = status === 'stopped' ? false : mergedIsPending
    const partialInput = isPending === false || status === 'stopped'
      ? undefined
      : previousRestoredTool && !livePartialInputChanged
        ? restoredMessage.partialInput
        : previousRestoredTool
          ? liveMessage.partialInput
          : liveMessage.partialInput ?? restoredMessage.partialInput
    const originalToolUseIdChanged = didToolFieldChangeAfterRestoredBaseline(
      liveMessage,
      previousRestoredTool,
      'originalToolUseId',
    )
    const parentToolUseIdChanged = didToolFieldChangeAfterRestoredBaseline(
      liveMessage,
      previousRestoredTool,
      'parentToolUseId',
    )
    return {
      ...restoredMessage,
      ...(liveMessage.transcriptMessageId && { transcriptMessageId: liveMessage.transcriptMessageId }),
      ...(liveMessage.permissionRequestId && {
        permissionRequestId: liveMessage.permissionRequestId,
        requestInstanceId: liveMessage.requestInstanceId,
        agentId: liveMessage.agentId,
        displayName: liveMessage.displayName,
      }),
      toolName: liveToolName && liveToolName !== 'unknown'
        ? liveMessage.toolName
        : restoredMessage.toolName,
      toolUseId: nonEmptyHistoryIdentityPart(liveMessage.toolUseId)
        ? liveMessage.toolUseId
        : restoredMessage.toolUseId,
      originalToolUseId:
        originalToolUseIdChanged &&
        nonEmptyHistoryIdentityPart(liveMessage.originalToolUseId)
          ? liveMessage.originalToolUseId
          : restoredMessage.originalToolUseId,
      parentToolUseId:
        parentToolUseIdChanged &&
        nonEmptyHistoryIdentityPart(liveMessage.parentToolUseId)
          ? liveMessage.parentToolUseId
          : restoredMessage.parentToolUseId,
      input,
      isPending,
      status,
      partialInput,
      ...(isPending && { inputBeforeStream: restoredMessage.input }),
      id: restoredMessage.id,
      timestamp: restoredMessage.timestamp,
    }
  }
  if (restoredMessage.type === 'tool_result' && liveMessage.type === 'tool_result') {
    return {
      ...restoredMessage,
      sourceToolAssistantUUID: liveMessage.sourceToolAssistantUUID ?? restoredMessage.sourceToolAssistantUUID,
      toolUseId: nonEmptyHistoryIdentityPart(liveMessage.toolUseId)
        ? liveMessage.toolUseId
        : restoredMessage.toolUseId,
      originalToolUseId:
        liveMessage.originalToolUseId ?? restoredMessage.originalToolUseId,
      parentToolUseId: liveMessage.parentToolUseId ?? restoredMessage.parentToolUseId,
      content: liveMessage.content === undefined
        ? restoredMessage.content
        : liveMessage.content,
      isError: liveMessage.isError,
      id: restoredMessage.id,
      timestamp: restoredMessage.timestamp,
    }
  }
  return restoredMessage
}

type CoalescibleProseMessage = Extract<UIMessage, { type: 'thinking' | 'assistant_text' | 'user_text' }>

function isCoalescibleProse(message: UIMessage): message is CoalescibleProseMessage {
  return message.type === 'thinking' ||
    message.type === 'assistant_text' ||
    message.type === 'user_text'
}

function sameRestoredProse(live: CoalescibleProseMessage, restored: UIMessage): boolean {
  if (restored.type !== live.type) return false
  // Live thinking concatenates consecutive streamed blocks while history joins
  // them with blank lines, so only the non-whitespace text identifies it.
  if (live.type === 'thinking') {
    return live.content.replace(/\s+/g, '') === restored.content.replace(/\s+/g, '')
  }
  return live.content.trim() === restored.content.trim()
}

/**
 * Thinking has no durable identity, and live text only carries a transcript id
 * once an unchanged cache was hydrated. Without this pass a cold merge keeps
 * the live copy beside its durable copy (issue #1476). A live row is the same
 * output only when both lists put it in the same gap between shared rows and
 * the same number of user turns away from that shared row; equal prose with no
 * shared anchor may still be a genuine newer reply and stays separate.
 */
function coalesceAnchoredLiveProse(
  merged: UIMessage[],
  liveIndexes: number[],
  restoredCount: number,
): void {
  const claimed = new Set(liveIndexes.filter((index) => index < restoredCount))
  const countUserRows = (rows: UIMessage[]) =>
    rows.reduce((count, row) => count + (row.type === 'user_text' ? 1 : 0), 0)
  const liveRowsBetween = (from: number, to: number) =>
    liveIndexes.slice(from, to).map((index) => merged[index]!)

  let previousAnchorOffset = -1
  for (let offset = 0; offset < liveIndexes.length; offset++) {
    const index = liveIndexes[offset]!
    if (index < restoredCount) {
      previousAnchorOffset = offset
      continue
    }
    const liveMessage = merged[index]!
    if (!isCoalescibleProse(liveMessage)) continue

    let nextAnchorOffset = offset + 1
    while (
      nextAnchorOffset < liveIndexes.length &&
      liveIndexes[nextAnchorOffset]! >= restoredCount
    ) nextAnchorOffset++
    const hasNextAnchor = nextAnchorOffset < liveIndexes.length
    if (previousAnchorOffset < 0 && !hasNextAnchor) continue

    const lowerBound = previousAnchorOffset < 0 ? -1 : liveIndexes[previousAnchorOffset]!
    const upperBound = hasNextAnchor ? liveIndexes[nextAnchorOffset]! : restoredCount
    if (upperBound <= lowerBound) continue

    // Count user turns from the preceding shared row when there is one,
    // otherwise back from the following shared row.
    const liveTurnDistance = previousAnchorOffset >= 0
      ? countUserRows(liveRowsBetween(previousAnchorOffset + 1, offset))
      : countUserRows(liveRowsBetween(offset + 1, nextAnchorOffset))
    let matchedIndex: number | undefined
    for (let candidate = lowerBound + 1; candidate < upperBound; candidate++) {
      if (claimed.has(candidate) || !sameRestoredProse(liveMessage, merged[candidate]!)) continue
      const restoredTurnDistance = previousAnchorOffset >= 0
        ? countUserRows(merged.slice(lowerBound + 1, candidate))
        : countUserRows(merged.slice(candidate + 1, upperBound))
      if (restoredTurnDistance !== liveTurnDistance) continue
      matchedIndex = candidate
      break
    }
    if (matchedIndex === undefined) continue

    claimed.add(matchedIndex)
    liveIndexes[offset] = matchedIndex
    previousAnchorOffset = offset
  }
}

function mergeColdRestoredHistoryIntoLiveMessages(
  restoredMessages: UIMessage[],
  liveMessages: UIMessage[],
  previousRestoredMessagesById?: ReadonlyMap<string, UIMessage>,
): UIMessage[] {
  // A live event can arrive after loadHistory starts but before its fetch
  // resolves. Use durable history as the ordered base and only coalesce rows
  // with stable identities. Equal id-less prose may be a genuine newer turn,
  // so a temporary duplicate is safer than dropping user-visible output.
  const merged = [...restoredMessages]
  const liveIndexes: number[] = []
  const messageIndexesByIdentity = new Map<string, number | null>()
  const recordIdentity = (identity: string, index: number) => {
    if (!messageIndexesByIdentity.has(identity)) {
      messageIndexesByIdentity.set(identity, index)
      return
    }
    if (messageIndexesByIdentity.get(identity) !== index) {
      messageIndexesByIdentity.set(identity, null)
    }
  }

  for (const [index, message] of merged.entries()) {
    for (const identity of strongHistoryMessageIdentities(message)) {
      recordIdentity(identity, index)
    }
  }

  for (const liveMessage of liveMessages) {
    const previousRestoredMessage = previousRestoredMessagesById?.get(liveMessage.id)
    const identities = strongHistoryMessageIdentities(liveMessage)
    // Older history omits the receipt source. A unique restored call must
    // confirm this issuer before its bare receipt can be overlaid.
    if (liveMessage.type === 'tool_result' && liveMessage.sourceToolAssistantUUID) {
      const callKey = historyToolKey(liveMessage, 'tool_use')
      const index = callKey ? messageIndexesByIdentity.get(callKey) : undefined
      const call = index == null ? undefined : merged[index]
      if (call?.type === 'tool_use' && toolIssuerUuid(call) === liveMessage.sourceToolAssistantUUID) {
        identities.push(historyToolKey(liveMessage, 'tool_result')!)
      }
    }
    // A permission can bind an existing L1 tool row before L2 replaces its UI id.
    // Only that row can supply the original identity. Workers may share tool ids.
    if (liveMessage.type === 'tool_use' && liveMessage.permissionRequestId &&
        previousRestoredMessage?.type === 'tool_use' && !previousRestoredMessage.permissionRequestId &&
        previousRestoredMessage.toolName === liveMessage.toolName &&
        previousRestoredMessage.toolUseId === liveMessage.toolUseId) {
      identities.push(...strongHistoryMessageIdentities(previousRestoredMessage))
    }
    const identityTargets = identities.reduce<Array<number | null>>((targets, identity) => {
      const target = messageIndexesByIdentity.get(identity)
      if (target !== undefined) targets.push(target)
      return targets
    }, [])
    const matchedIndexes = new Set(identityTargets.filter(
      (index): index is number => index !== null,
    ))
    const matchedIndex = !identityTargets.includes(null) && matchedIndexes.size === 1
      ? matchedIndexes.values().next().value
      : undefined

    if (matchedIndex === undefined) {
      const appendedIndex = merged.push(liveMessage) - 1
      liveIndexes.push(appendedIndex)
      for (const identity of identities) {
        recordIdentity(identity, appendedIndex)
      }
      continue
    }

    liveIndexes.push(matchedIndex)
    const overlaidMessage = overlayLiveHistoryMessage(
      merged[matchedIndex]!,
      liveMessage,
      previousRestoredMessage,
    )
    merged[matchedIndex] = overlaidMessage
    const overlaidIdentities = new Set([
      ...identities,
      ...strongHistoryMessageIdentities(overlaidMessage),
    ])
    for (const identity of overlaidIdentities) {
      recordIdentity(identity, matchedIndex)
    }
  }

  const restoredCount = restoredMessages.length
  coalesceAnchoredLiveProse(merged, liveIndexes, restoredCount)

  // A bounded REST page is only a suffix of the transcript. Unmatched live
  // rows can be an older cached prefix, not just new output. Place them by
  // shared identities while leaving the durable page's order untouched.
  const earliestTimestamp = restoredMessages.reduce((earliest, message) =>
    Number.isFinite(message.timestamp) ? Math.min(earliest, message.timestamp) : earliest, Infinity)
  const olderPrefix = new Set<number>()
  for (const index of liveIndexes) {
    const timestamp = merged[index]!.timestamp
    if (index < restoredCount || !Number.isFinite(earliestTimestamp) ||
      !Number.isFinite(timestamp) || timestamp >= earliestTimestamp) break
    olderPrefix.add(index)
  }
  const beforeRows = new Map<number, UIMessage[]>()
  const placed = new Set<number>()
  let nextAnchor = restoredCount
  for (let offset = liveIndexes.length - 1; offset >= 0; offset--) {
    const index = liveIndexes[offset]!
    if (index < restoredCount) {
      nextAnchor = Math.min(nextAnchor, index)
      continue
    }
    if (placed.has(index)) continue
    placed.add(index)
    const message = merged[index]!
    // Only a disconnected leading prefix can use timestamps as a fallback.
    // Shared anchors take precedence over clocks, and a later cache row must
    // never jump ahead of an earlier one because its clock moved backwards.
    const before = nextAnchor === restoredCount && olderPrefix.has(index) ? 0 : nextAnchor
    const bucket = beforeRows.get(before) ?? []
    bucket.push(message)
    beforeRows.set(before, bucket)
  }
  const ordered: UIMessage[] = []
  for (let index = 0; index <= restoredCount; index++) {
    ordered.push(...(beforeRows.get(index)?.reverse() ?? []))
    if (index < restoredCount) ordered.push(merged[index]!)
  }
  return collapseDuplicateStoppedStatuses(ordered)
}

function needsTranscriptIdHydrationRetry(session: PerSessionState | undefined): boolean {
  if (!session || session.chatState !== 'idle') return false

  let currentTurnHasHydratedUser = false
  for (const message of session.messages) {
    if (message.type === 'user_text') {
      currentTurnHasHydratedUser = Boolean(message.transcriptMessageId)
      continue
    }
    if (
      currentTurnHasHydratedUser &&
      message.type === 'assistant_text' &&
      !message.transcriptMessageId
    ) {
      return true
    }
  }

  return false
}

function refreshCompletedTranscriptHistory(
  get: () => ChatStore,
  sessionId: string,
): void {
  const lifecycleGeneration = currentHistoryLifecycle(sessionId)
  void get().loadHistory(sessionId).then(() => {
    const session = get().sessions[sessionId]
    if (
      !isCurrentHistoryLifecycle(sessionId, lifecycleGeneration) ||
      session?.historyBootstrapDisabled === true ||
      session?.awaitingReconnectSync === true ||
      !needsTranscriptIdHydrationRetry(session)
    ) return
    setTimeout(() => {
      const retrySession = get().sessions[sessionId]
      if (
        !isCurrentHistoryLifecycle(sessionId, lifecycleGeneration) ||
        retrySession?.historyBootstrapDisabled === true ||
        retrySession?.awaitingReconnectSync === true ||
        !needsTranscriptIdHydrationRetry(retrySession)
      ) return
      void get().loadHistory(sessionId)
    }, 750)
  })
}

const collaborationHistoryRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>()
const refreshCollaborationSessionList = createAsyncRefreshCoalescer(
  () => useSessionStore.getState().fetchSessions(),
)

/** Debounced idle-only transcript refetch for collaboration deliveries. */
function scheduleCollaborationHistoryRefresh(sessionId: string): void {
  if (collaborationHistoryRefreshTimers.has(sessionId)) return
  collaborationHistoryRefreshTimers.set(sessionId, setTimeout(() => {
    collaborationHistoryRefreshTimers.delete(sessionId)
    const store = useChatStore.getState()
    const session = store.sessions[sessionId]
    if (!session || session.chatState !== 'idle') return
    if (session.historyBootstrapDisabled === true || session.awaitingReconnectSync === true) return
    void store.reloadHistory(sessionId, {
      messages: session.messages,
      backgroundAgentTasks: session.backgroundAgentTasks,
    })
  }, 1200))
}

function reconcileCompletedTranscriptHistory(
  get: () => ChatStore,
  sessionId: string,
  replaceHistory: boolean,
): void {
  const session = get().sessions[sessionId]
  if (
    !session ||
    session.historyBootstrapDisabled === true ||
    session.awaitingReconnectSync === true
  ) return

  if (!replaceHistory) {
    refreshCompletedTranscriptHistory(get, sessionId)
    return
  }

  void get().reloadHistory(sessionId, {
    messages: session.messages,
    backgroundAgentTasks: session.backgroundAgentTasks,
  })
}

function normalizeMemoryEventFiles(data: unknown): MemoryEventFile[] {
  if (!data || typeof data !== 'object') return []
  const writtenPaths = (data as { writtenPaths?: unknown }).writtenPaths
  if (!Array.isArray(writtenPaths)) return []
  return writtenPaths
    .filter((path): path is string => typeof path === 'string' && path.trim().length > 0)
    .map((path) => ({ path, action: 'saved' as const }))
}

function normalizeMemoryTeamCount(data: unknown): number | undefined {
  if (!data || typeof data !== 'object') return undefined
  const teamCount = (data as { teamCount?: unknown }).teamCount
  return typeof teamCount === 'number' && Number.isFinite(teamCount)
    ? teamCount
    : undefined
}

function normalizeNotificationPreview(content: string): string {
  return content
    .replace(/```[\s\S]*?```/g, ' code block ')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[*_~>#-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function buildAgentCompletionNotification(
  sessionId: string,
  messages: UIMessage[],
  text: string,
): { title: string; body: string; dedupeKey: string } | null {
  const preview = normalizeNotificationPreview(text)
  if (!preview) return null

  const lastAssistant = [...messages].reverse().find((message) => message.type === 'assistant_text')
  const suffix = preview.length > AGENT_COMPLETION_NOTIFICATION_PREVIEW_CHARS ? '...' : ''
  return {
    title: t('notification.replyComplete'),
    body: preview.slice(0, AGENT_COMPLETION_NOTIFICATION_PREVIEW_CHARS) + suffix,
    dedupeKey: `agent-completion:${sessionId}:${lastAssistant?.id ?? Date.now()}`,
  }
}

function isScheduledTaskTurn(session: PerSessionState): boolean {
  if (session.scheduledTaskTurn === true) return true
  // A renderer can join an already-running turn through durable history rather
  // than its live replay. Ignore unconsumed guides when finding that turn.
  for (let index = session.messages.length - 1; index >= 0; index--) {
    const message = session.messages[index]
    if (message?.type === 'user_text' && !message.optimisticQueued) return !!message.scheduledTask
  }
  return false
}

/** Helper: immutably update a specific session within the sessions record */
function updateSessionIn(
  sessions: Record<string, PerSessionState>,
  sessionId: string,
  updater: (s: PerSessionState) => Partial<PerSessionState>,
): Record<string, PerSessionState> {
  const session = sessions[sessionId]
  if (!session) return sessions
  return { ...sessions, [sessionId]: { ...session, ...updater(session) } }
}

type SlashCommandState = PerSessionState['slashCommands'][number]

function normalizeSlashCommand(command: unknown): SlashCommandState | null {
  if (!command || typeof command !== 'object') return null
  const candidate = command as {
    name?: unknown
    description?: unknown
    argumentHint?: unknown
    kind?: unknown
    source?: unknown
  }
  if (typeof candidate.name !== 'string' || !candidate.name) return null
  const kind: SlashCommandKind | undefined =
    candidate.kind === 'command' || candidate.kind === 'skill' || candidate.kind === 'agent'
      ? candidate.kind
      : undefined
  const source: SlashCommandSource | undefined =
    candidate.source === 'user' || candidate.source === 'project' || candidate.source === 'plugin'
      ? candidate.source
      : undefined
  return {
    name: candidate.name,
    description: typeof candidate.description === 'string' ? candidate.description : '',
    ...(typeof candidate.argumentHint === 'string' && candidate.argumentHint
      ? { argumentHint: candidate.argumentHint }
      : {}),
    ...(kind ? { kind } : {}),
    ...(source ? { source } : {}),
  }
}

function normalizeSlashCommandList(commands: ReadonlyArray<unknown>): SlashCommandState[] {
  return commands
    .map(normalizeSlashCommand)
    .filter((command): command is SlashCommandState => command !== null)
}

function mergeSlashCommandUpdates(
  current: ReadonlyArray<SlashCommandState>,
  incoming: ReadonlyArray<SlashCommandState>,
): SlashCommandState[] {
  const merged = new Map<string, SlashCommandState>()
  for (const command of current) {
    if (command.name) merged.set(command.name, command)
  }
  for (const command of incoming) {
    if (!command.name) continue
    const currentCommand = merged.get(command.name)
    merged.set(command.name, {
      ...currentCommand,
      ...command,
      ...(command.kind ?? currentCommand?.kind
        ? { kind: command.kind ?? currentCommand?.kind }
        : {}),
      ...(command.source ?? currentCommand?.source
        ? { source: command.source ?? currentCommand?.source }
        : {}),
    })
  }
  return [...merged.values()]
}

function readUsageToken(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function summarizeTokenUsageFromHistory(messages: MessageEntry[]): TokenUsage | null {
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheCreationTokens = 0
  // A reply with thinking + text + a dozen tool_use blocks arrives as fourteen lines that each
  // carry a `usage` object, and the lines need not agree: the first can be zero/partial with the
  // final numbers on a later line. Summing per line is the 2.2x inflation, keeping the first
  // under-counts. The server stamps `usageKey`; per key each field counts at the largest value any
  // line reported and only the excess is added. Lines with no key are always counted whole.
  const counted = new Map<string, [number, number, number, number]>()

  for (const message of messages) {
    const usage = message.usage
    if (!usage) continue
    const current: [number, number, number, number] = [
      readUsageToken(usage.input_tokens),
      readUsageToken(usage.output_tokens),
      readUsageToken(usage.cache_read_input_tokens),
      readUsageToken(usage.cache_creation_input_tokens),
    ]
    const previous = message.usageKey ? counted.get(message.usageKey) : undefined
    const total = previous
      ? (current.map((value, index) => Math.max(value, previous[index]!)) as [number, number, number, number])
      : current
    if (message.usageKey) counted.set(message.usageKey, total)
    inputTokens += total[0] - (previous?.[0] ?? 0)
    outputTokens += total[1] - (previous?.[1] ?? 0)
    cacheReadTokens += total[2] - (previous?.[2] ?? 0)
    cacheCreationTokens += total[3] - (previous?.[3] ?? 0)
  }

  if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheCreationTokens === 0) {
    return null
  }

  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    ...(cacheReadTokens > 0 ? { cache_read_tokens: cacheReadTokens } : {}),
    ...(cacheCreationTokens > 0 ? { cache_creation_tokens: cacheCreationTokens } : {}),
  }
}

function transcriptToolUseIds(messages: MessageEntry[]): Set<string> {
  const ids = new Set<string>()
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue
    for (const block of message.content as AssistantHistoryBlock[]) {
      if (block.type !== 'tool_use') continue
      if (block.id) ids.add(block.id)
      if (block.original_tool_use_id) ids.add(block.original_tool_use_id)
    }
  }
  return ids
}

function sessionOwnedActivityToolUseIds(session: PerSessionState | undefined): Set<string> {
  const ids = new Set<string>()
  for (const message of session?.messages ?? []) {
    if (message.type === 'tool_use' && !message.parentToolUseId) {
      ids.add(message.toolUseId)
    }
  }
  for (const task of Object.values(session?.backgroundAgentTasks ?? {})) {
    ids.add(task.taskId)
    if (task.toolUseId) ids.add(task.toolUseId)
  }
  return ids
}

/**
 * A parse failure on a 200 has no status to show, and its raw text
 * ("Unexpected end of JSON input") says nothing a reader can act on. Say what
 * actually happened instead.
 */
function describeHistoryLoadError(error: unknown): string {
  if (error instanceof ApiResponseParseError) {
    return error.tooLarge ? t('session.historyTooLarge') : t('session.historyLoadFailed')
  }
  return error instanceof Error ? error.message : String(error)
}

async function fetchAndMapSessionHistory(
  sessionId: string,
  existingOwnedToolUseIds = new Set<string>(),
  signal?: AbortSignal,
) {
  const response = await sessionsApi.getFullHistory(sessionId, { signal })
  const { page } = response
  const historyComplete = !page || page.historyComplete
  const messages = historyComplete ? response.messages : []
  const taskNotifications = historyComplete ? response.taskNotifications : []
  const uiMessages = mapHistoryMessagesToUiMessages(response.messages)
  // Session history intentionally joins child tool activity back into the
  // parent transcript for the conversation timeline. Activity ownership is
  // narrower: restoring from that joined stream would put a child's shell
  // jobs and notifications into the parent rail after every reload.
  const rootRunMessages = messages.filter((message) => !message.parentToolUseId)
  const rootToolUseIds = transcriptToolUseIds(rootRunMessages)
  const rootShellTasks = reconstructBackgroundShellTasks(rootRunMessages)
  const rootRunNotifications = (taskNotifications ?? []).filter(rootWorkflowTaskFilter(sessionId)).map((notification) => {
    // After a server restart, a late Stop can only persist the task ID as its
    // tool anchor. Recover the real anchor from this root run's Bash result so
    // the terminal survives cold history loading and links to the right tool.
    const rootShellTask = rootShellTasks[notification.taskId]
    if (
      !notification.ownerAgentId &&
      notification.toolUseId === notification.taskId &&
      rootShellTask?.toolUseId
    ) {
      return { ...notification, toolUseId: rootShellTask.toolUseId }
    }
    return notification
  }).filter(
    (notification) => (
      !notification.ownerAgentId && (
        // workflow_run_id predates owner_agent_id. Keep restoring those
        // legacy root workflow terminals; newly owned child runs carry an
        // explicit owner and are rejected by the guard above.
        Boolean(notification.workflowRunId) ||
        rootToolUseIds.has(notification.toolUseId) ||
        existingOwnedToolUseIds.has(notification.toolUseId) ||
        existingOwnedToolUseIds.has(notification.taskId)
      )
    ),
  )
  const restoredActivity = reconstructRunActivityFromTranscript(
    rootRunMessages,
    rootRunNotifications,
  )
  const restoredGoalState = deriveActiveGoalStateFromMessages(historyComplete ? uiMessages : [])
  return {
    page,
    historyComplete,
    uiMessages,
    activeGoal: restoredGoalState.activeGoal,
    hasRestoredGoalState: restoredGoalState.hasStateEvidence,
    restoredNotifications: restoredActivity.agentTaskNotifications,
    restoredBackgroundTasks: restoredActivity.backgroundAgentTasks,
    lastTodos: extractLastTodoWriteFromHistory(messages),
    hasMessagesAfterTaskCompletion: hasUserMessagesAfterTaskCompletion(messages),
    tokenUsage: summarizeTokenUsageFromHistory(messages),
  }
}

function recoveryMatchesHistorySource(pageVersion: string, recoveryVersion: string): boolean {
  if (pageVersion === recoveryVersion) return true
  const page = pageVersion.split(':')
  const recovery = recoveryVersion.split(':')
  // A newer append-only snapshot can restore an older page. Equal-size
  // rewrites and inode replacements must never restore stale session state.
  return page.length === 4 && recovery.length === 4 && page[0] === recovery[0] && page[1] === recovery[1]
    && Number.isFinite(Number(page[2])) && Number(recovery[2]) > Number(page[2])
}

async function recoverSessionHistory(
  sessionId: string,
  sourceVersion: string,
  requestedActiveGoalRevision: number,
): Promise<void> {
  const baseline = useChatStore.getState().sessions[sessionId]
  if (!baseline) return
  historyRecoveryControllers.get(sessionId)?.abort()
  const controller = new AbortController()
  historyRecoveryControllers.set(sessionId, controller)
  const lifecycle = currentHistoryLifecycle(sessionId)
  const taskBaseline = useCLITaskStore.getState()
  useChatStore.getState().applyBoundedUpdate((state) => ({ sessions: updateSessionIn(state.sessions, sessionId, () => ({ historyRecoveryStatus: 'loading' })) }))
  try {
    const recovery = await sessionsApi.getHistoryRecovery(sessionId, { signal: controller.signal, timeout: 120_000 })
    if (controller.signal.aborted || !isCurrentHistoryLifecycle(sessionId, lifecycle)) return
    if (!recoveryMatchesHistorySource(sourceVersion, recovery.sourceVersion)) {
      useChatStore.getState().applyBoundedUpdate((state) => ({ sessions: updateSessionIn(state.sessions, sessionId, () => ({ historyRecoveryStatus: 'incomplete' })) }))
      return
    }
    const complete = recovery.completeness ?? { goal: recovery.status === 'ready', todos: recovery.status === 'ready', activity: recovery.status === 'ready', usage: recovery.status === 'ready' }
    const rootMessages = recovery.messages.filter((message) => !message.parentToolUseId)
    const goal = deriveActiveGoalStateFromMessages(mapHistoryMessagesToUiMessages(rootMessages))
    const rootNotifications = (recovery.taskNotifications ?? []).filter(item => !item.ownerAgentId).filter(rootWorkflowTaskFilter(sessionId))
    const activity = reconstructRunActivityFromTranscript(rootMessages, rootNotifications)
    useChatStore.getState().applyBoundedUpdate((state) => ({ sessions: updateSessionIn(state.sessions, sessionId, (current) => {
      const backgroundAgentTasks = complete.activity && current.backgroundAgentTasks === baseline.backgroundAgentTasks
        ? mergeBackgroundAgentTaskRecords(current.backgroundAgentTasks ?? {}, activity.backgroundAgentTasks)
        : current.backgroundAgentTasks
      return {
        historyRecoveryStatus: recovery.status,
        activeGoal: activeGoalAfterHistoryLoad(current, requestedActiveGoalRevision, goal.activeGoal, complete.goal),
        tokenUsage: complete.usage && current.tokenUsage === baseline.tokenUsage ? recovery.tokenUsage ?? current.tokenUsage : current.tokenUsage,
        backgroundAgentTasks,
        agentTaskNotifications: complete.activity && current.agentTaskNotifications === baseline.agentTaskNotifications
          ? mergeAgentTaskNotificationRecords(current.agentTaskNotifications, activity.agentTaskNotifications, backgroundAgentTasks ?? {})
          : current.agentTaskNotifications,
      }
    }) }))
    const taskCurrent = useCLITaskStore.getState()
    if (complete.todos && taskCurrent.sessionId === taskBaseline.sessionId && taskCurrent.tasks === taskBaseline.tasks) {
      taskCurrent.setTasksFromTodos(extractLastTodoWriteFromHistory(rootMessages) ?? [], sessionId)
      if (hasUserMessagesAfterTaskCompletion(rootMessages)) taskCurrent.markCompletedAndDismissed(sessionId)
    }
  } catch {
    if (!controller.signal.aborted && isCurrentHistoryLifecycle(sessionId, lifecycle)) {
      useChatStore.getState().applyBoundedUpdate((state) => ({ sessions: updateSessionIn(state.sessions, sessionId, () => ({ historyRecoveryStatus: 'error' })) }))
    }
  } finally {
    if (historyRecoveryControllers.get(sessionId) === controller) historyRecoveryControllers.delete(sessionId)
  }
}

type HistoryLoadInFlight = {
  controller: AbortController
  lifecycleGeneration: number
  promise: Promise<void>
}

type TerminalReconnectHistoryBoundary = {
  lifecycleGeneration: number
  preHydrationGap: boolean
  activated: boolean
  latestTerminalBoundaryCaptured: boolean
  baselineMessagesById: Map<string, UIMessage>
  latestTerminalBaselineMessagesById: Map<string, UIMessage>
  /** Durable rows applied by L1 after a pre-hydration gap began. */
  preHydrationRestoredMessagesById: Map<string, UIMessage>
  baselineBackgroundAgentTasks: Record<string, BackgroundAgentTask>
  baselineAgentTaskNotifications: Record<string, AgentTaskNotification>
  snapshotActiveBackgroundTaskIds: Set<string> | null
  snapshotSettledBackgroundAgentTasks: Record<string, BackgroundAgentTask>
  requestedTokenUsage: TokenUsage | undefined
  requestedActiveGoalRevision: number
  requestedTaskStoreSessionId: string | null
  requestedTasks: ReturnType<typeof useCLITaskStore.getState>['tasks']
  requestedReloadCompletionGeneration: number
  latestReconnectTokenUsage: TokenUsage | undefined
  latestReconnectActiveGoalRevision: number
  latestReconnectTaskStoreSessionId: string | null
  latestReconnectTasks: ReturnType<typeof useCLITaskStore.getState>['tasks']
  latestReconnectReloadCompletionGeneration: number
}

const historyLoadsInFlight = new Map<string, HistoryLoadInFlight>()
const historyRecoveryControllers = new Map<string, AbortController>()
const historyPageControllers = new Map<string, AbortController>()
// Rows produced by the most recent durable history load, per session. Idle-tab
// eviction only drops a transcript whose every row is still one of these
// objects; anything else may be live state REST has not caught up with yet.
const durableHistoryRows = new Map<string, WeakSet<UIMessage>>()
/** Test-only: register fixture rows as durable so eviction can exercise them. */
function markHistoryRowsDurable(sessionId: string, rows: UIMessage[]) {
  durableHistoryRows.set(sessionId, new WeakSet(rows))
}
// Older-than-budget history is loaded on explicit request only. The timeline
// mounts one array, so every page is prepended to `session.messages` directly.
async function fetchOlderHistoryPage(sessionId: string, cursor: string, signal: AbortSignal): Promise<{ messages: UIMessage[]; page: SessionHistoryPage['page'] }> {
  const response = await sessionsApi.getHistoryPage(sessionId, { cursor }, { signal })
  return { messages: mapHistoryMessagesToUiMessages(response.messages), page: response.page }
}

const historyReloadControllers = new Map<string, AbortController>()
const historyReloadGenerations = new Map<string, number>()
const historyReloadCompletionGenerations = new Map<string, number>()
const historyLifecycleGenerations = new Map<string, number>()
const terminalReconnectHistoryBoundaries = new Map<
  string,
  TerminalReconnectHistoryBoundary
>()

export function currentHistoryLifecycle(sessionId: string): number {
  return historyLifecycleGenerations.get(sessionId) ?? 0
}

function advanceHistoryLifecycle(sessionId: string): number {
  const nextGeneration = currentHistoryLifecycle(sessionId) + 1
  historyLifecycleGenerations.set(sessionId, nextGeneration)
  clearTimeout(collaborationHistoryRefreshTimers.get(sessionId))
  collaborationHistoryRefreshTimers.delete(sessionId)
  historyLoadsInFlight.get(sessionId)?.controller.abort()
  historyLoadsInFlight.delete(sessionId)
  historyReloadControllers.get(sessionId)?.abort()
  historyReloadControllers.delete(sessionId)
  historyRecoveryControllers.get(sessionId)?.abort()
  historyRecoveryControllers.delete(sessionId)
  historyPageControllers.get(sessionId)?.abort()
  historyPageControllers.delete(sessionId)
  terminalReconnectHistoryBoundaries.delete(sessionId)
  return nextGeneration
}

function isCurrentHistoryLifecycle(sessionId: string, generation: number): boolean {
  return currentHistoryLifecycle(sessionId) === generation
}

function isReconnectDiscardableForegroundMessage(message: UIMessage): boolean {
  return message.type === 'assistant_text' ||
    message.type === 'thinking' ||
    message.type === 'tool_use' ||
    message.type === 'tool_result'
}

function liveBackgroundTasksAfterBoundary(
  current: Record<string, BackgroundAgentTask>,
  boundary: TerminalReconnectHistoryBoundary,
): Record<string, BackgroundAgentTask> {
  return Object.fromEntries(Object.entries(current).filter(([key, task]) => {
    const confirmedActive = boundary.snapshotActiveBackgroundTaskIds?.has(task.taskId)
    const wasSettledBySnapshot =
      boundary.snapshotSettledBackgroundAgentTasks[key] === task
    return confirmedActive || (task.workflowRunId && task.status !== 'running' && !wasSettledBySnapshot) || (
      !wasSettledBySnapshot && boundary.baselineBackgroundAgentTasks[key] !== task
    )
  }))
}

function liveAgentTaskNotificationsAfterBoundary(
  current: Record<string, AgentTaskNotification>,
  boundary: TerminalReconnectHistoryBoundary,
): Record<string, AgentTaskNotification> {
  const baseline = new Set(Object.values(boundary.baselineAgentTaskNotifications))
  return Object.fromEntries(Object.entries(current).filter(([, notification]) =>
    notification.workflowRunId || !baseline.has(notification)))
}

function restoredAgentTaskNotificationsAfterBoundary(
  restored: Record<string, AgentTaskNotification>,
  current: Record<string, AgentTaskNotification>,
  liveBackgroundTasks: Record<string, BackgroundAgentTask>,
  boundary: TerminalReconnectHistoryBoundary,
): Record<string, AgentTaskNotification> {
  const deletedIds = new Set(Object.values(boundary.baselineAgentTaskNotifications).map(task => task.taskId))
  for (const task of Object.values(current)) deletedIds.delete(task.taskId)
  return Object.fromEntries(Object.entries(restored).filter(([, notification]) =>
    !deletedIds.has(notification.taskId) &&
    !boundary.snapshotActiveBackgroundTaskIds?.has(notification.taskId) &&
    liveBackgroundTasks[notification.taskId]?.status !== 'running'))
}

function restartBackgroundTaskFromSnapshot(
  task: BackgroundAgentTask,
  now: number,
): BackgroundAgentTask {
  const restarted = { ...task }
  delete restarted.summary
  delete restarted.result
  delete restarted.lastToolName
  delete restarted.outputFile
  delete restarted.usage
  return {
    ...restarted,
    status: 'running',
    startedAt: now,
    updatedAt: now,
  }
}

// The transcript and workflow sidecars can finish loading in either order.
// Keep the raw attempt in workflowStore while the active id is unresolved,
// but don't leave its old stop target, output or inline row in Activity.
function pruneWorkflowActivity(sessionId: string, session: PerSessionState) {
  const keep = rootWorkflowTaskFilter(sessionId)
  const tasks = Object.entries(session.backgroundAgentTasks ?? {})
  const stale = new Set(tasks.filter(([, task]) => !keep(task)).map(([, task]) => task.taskId))
  if (!stale.size) return
  return {
    backgroundAgentTasks: Object.fromEntries(tasks.filter(([, task]) => !stale.has(task.taskId))),
    agentTaskNotifications: Object.fromEntries(Object.entries(session.agentTaskNotifications)
      .filter(([, task]) => !stale.has(task.taskId))),
    messages: session.messages.filter(row => row.type !== 'background_task' || !stale.has(row.task.taskId)),
    pendingBackgroundContinue: session.pendingBackgroundContinue?.filter(task => !stale.has(task.taskId)),
  }
}

function applyReconnectActiveTaskSnapshot(
  tasks: Record<string, BackgroundAgentTask>,
  activeTaskIds: Set<string> | null,
): Record<string, BackgroundAgentTask> {
  if (!activeTaskIds) return tasks
  const active = resolveActiveBackgroundTaskIds(activeTaskIds, tasks)
  return reconcileBackgroundAgentTasksWithActiveSnapshot(tasks, active, Date.now()).tasks
}

function ensureTerminalReconnectHistoryBoundary(
  sessionId: string,
  session: PerSessionState | undefined,
  options?: { activated?: boolean; preHydrationGap?: boolean },
): TerminalReconnectHistoryBoundary | undefined {
  const lifecycleGeneration = currentHistoryLifecycle(sessionId)
  const existing = terminalReconnectHistoryBoundaries.get(sessionId)
  if (existing?.lifecycleGeneration === lifecycleGeneration) {
    if (
      (options?.activated ?? true) &&
      (!existing.activated || !existing.latestTerminalBoundaryCaptured)
    ) {
      const latestTerminalBaselineMessagesById = new Map(
        existing.latestTerminalBaselineMessagesById,
      )
      for (const message of session?.messages ?? []) {
        if (isReconnectDiscardableForegroundMessage(message)) {
          latestTerminalBaselineMessagesById.set(message.id, message)
        }
      }
      const activatedBoundary = {
        ...existing,
        activated: true,
        latestTerminalBoundaryCaptured: true,
        // Once a terminal request starts, its newest boundary becomes the
        // retry baseline as well. If that request fails and a later reconnect
        // is running, its cold backfill must not compare live revisions with
        // values captured before an older socket gap.
        baselineMessagesById: latestTerminalBaselineMessagesById,
        latestTerminalBaselineMessagesById,
        requestedTokenUsage: existing.latestReconnectTokenUsage,
        requestedActiveGoalRevision: existing.latestReconnectActiveGoalRevision,
        requestedTaskStoreSessionId: existing.latestReconnectTaskStoreSessionId,
        requestedTasks: existing.latestReconnectTasks,
        requestedReloadCompletionGeneration:
          existing.latestReconnectReloadCompletionGeneration,
      }
      terminalReconnectHistoryBoundaries.set(sessionId, activatedBoundary)
      return activatedBoundary
    }
    return existing
  }
  if (existing) terminalReconnectHistoryBoundaries.delete(sessionId)
  if (!session) return undefined

  const taskStore = useCLITaskStore.getState()
  const boundary: TerminalReconnectHistoryBoundary = {
    lifecycleGeneration,
    preHydrationGap: options?.preHydrationGap ?? false,
    activated: options?.activated ?? true,
    latestTerminalBoundaryCaptured: options?.activated ?? true,
    baselineMessagesById: new Map(
      session.messages.map((message) => [message.id, message]),
    ),
    latestTerminalBaselineMessagesById: new Map(
      session.messages.map((message) => [message.id, message]),
    ),
    preHydrationRestoredMessagesById: new Map(),
    baselineBackgroundAgentTasks: session.backgroundAgentTasks ?? {},
    baselineAgentTaskNotifications: session.agentTaskNotifications,
    snapshotActiveBackgroundTaskIds: null,
    snapshotSettledBackgroundAgentTasks: {},
    requestedTokenUsage: session.tokenUsage,
    requestedActiveGoalRevision: session.activeGoalRevision ?? 0,
    requestedTaskStoreSessionId: taskStore.sessionId,
    requestedTasks: taskStore.tasks,
    requestedReloadCompletionGeneration:
      historyReloadCompletionGenerations.get(sessionId) ?? 0,
    latestReconnectTokenUsage: session.tokenUsage,
    latestReconnectActiveGoalRevision: session.activeGoalRevision ?? 0,
    latestReconnectTaskStoreSessionId: taskStore.sessionId,
    latestReconnectTasks: taskStore.tasks,
    latestReconnectReloadCompletionGeneration:
      historyReloadCompletionGenerations.get(sessionId) ?? 0,
  }
  terminalReconnectHistoryBoundaries.set(sessionId, boundary)
  return boundary
}

function rebaseReferenceRecord<T>(
  baseline: Record<string, T>,
  before: Record<string, T>,
  after: Record<string, T>,
): Record<string, T> {
  const rebased = { ...baseline }
  const keys = new Set([
    ...Object.keys(baseline),
    ...Object.keys(before),
    ...Object.keys(after),
  ])
  for (const key of keys) {
    // A changed reference (including deletion) is a post-gap live mutation.
    // Leave its older baseline untouched so the next backfill preserves it.
    if (baseline[key] !== before[key]) continue
    const afterValue = after[key]
    if (afterValue === undefined) delete rebased[key]
    else rebased[key] = afterValue
  }
  return rebased
}

function rebasePreHydrationBoundaryAfterHistoryApply(
  sessionId: string,
  before: Pick<
    PerSessionState,
    'messages' | 'tokenUsage' | 'backgroundAgentTasks' | 'agentTaskNotifications'
  >,
  after: Pick<
    PerSessionState,
    'messages' | 'tokenUsage' | 'backgroundAgentTasks' | 'agentTaskNotifications'
  >,
): void {
  const boundary = terminalReconnectHistoryBoundaries.get(sessionId)
  if (
    !boundary?.preHydrationGap ||
    boundary.lifecycleGeneration !== currentHistoryLifecycle(sessionId)
  ) return

  const postGapMessages = before.messages.filter((message) =>
    boundary.baselineMessagesById.get(message.id) !== message)
  const postGapMessageRefs = new Set(postGapMessages)
  const postGapMessageIds = new Set(postGapMessages.map((message) => message.id))
  const postGapMessageIdentities = new Set(
    postGapMessages.flatMap(strongHistoryMessageIdentities),
  )
  const isPostGapLiveMessage = (message: UIMessage) =>
    postGapMessageRefs.has(message) ||
    postGapMessageIds.has(message.id) ||
    strongHistoryMessageIdentities(message).some((identity) =>
      postGapMessageIdentities.has(identity))

  const baselineMessagesById = new Map(boundary.baselineMessagesById)
  const latestTerminalBaselineMessagesById = new Map(
    boundary.latestTerminalBaselineMessagesById,
  )
  const preHydrationRestoredMessagesById = new Map(
    boundary.preHydrationRestoredMessagesById,
  )
  for (const message of after.messages) {
    if (isPostGapLiveMessage(message)) continue
    // The apply output is made only from the REST rows and the current live
    // array. Anything that is not traceable to a post-gap live row is L1
    // durable state (or an unchanged pre-gap row) and may become baseline.
    baselineMessagesById.set(message.id, message)
    latestTerminalBaselineMessagesById.set(message.id, message)
    if (boundary.baselineMessagesById.get(message.id) !== message) {
      preHydrationRestoredMessagesById.set(message.id, message)
    }
  }

  const tokenUsageWasUnchanged =
    before.tokenUsage === boundary.requestedTokenUsage
  const rebasedBoundary: TerminalReconnectHistoryBoundary = {
    ...boundary,
    baselineMessagesById,
    latestTerminalBaselineMessagesById,
    preHydrationRestoredMessagesById,
    baselineBackgroundAgentTasks: rebaseReferenceRecord(
      boundary.baselineBackgroundAgentTasks,
      before.backgroundAgentTasks ?? {},
      after.backgroundAgentTasks ?? {},
    ),
    baselineAgentTaskNotifications: rebaseReferenceRecord(
      boundary.baselineAgentTaskNotifications,
      before.agentTaskNotifications,
      after.agentTaskNotifications,
    ),
    ...(tokenUsageWasUnchanged
      ? {
          requestedTokenUsage: after.tokenUsage,
          latestReconnectTokenUsage: after.tokenUsage,
        }
      : {}),
  }
  terminalReconnectHistoryBoundaries.set(sessionId, rebasedBoundary)
}

function rebasePreHydrationBoundaryAfterTaskHistoryApply(
  sessionId: string,
  beforeSessionId: string | null,
  beforeTasks: ReturnType<typeof useCLITaskStore.getState>['tasks'],
): void {
  const boundary = terminalReconnectHistoryBoundaries.get(sessionId)
  if (
    !boundary?.preHydrationGap ||
    boundary.lifecycleGeneration !== currentHistoryLifecycle(sessionId) ||
    boundary.requestedTaskStoreSessionId !== beforeSessionId ||
    boundary.requestedTasks !== beforeTasks
  ) return
  const currentTaskStore = useCLITaskStore.getState()
  terminalReconnectHistoryBoundaries.set(sessionId, {
    ...boundary,
    requestedTaskStoreSessionId: currentTaskStore.sessionId,
    requestedTasks: currentTaskStore.tasks,
    latestReconnectTaskStoreSessionId: currentTaskStore.sessionId,
    latestReconnectTasks: currentTaskStore.tasks,
  })
}

function recordReconnectBackgroundTaskSnapshot(
  sessionId: string,
  before: Record<string, BackgroundAgentTask>,
  after: Record<string, BackgroundAgentTask>,
  activeTaskIds: Set<string>,
): void {
  const boundary = terminalReconnectHistoryBoundaries.get(sessionId)
  if (boundary?.lifecycleGeneration !== currentHistoryLifecycle(sessionId)) return

  const snapshotSettledBackgroundAgentTasks = {
    ...boundary.snapshotSettledBackgroundAgentTasks,
  }
  for (const [key, task] of Object.entries(before)) {
    const settledTask = after[key]
    if (task.status !== 'running' || settledTask?.status === 'running') continue
    if (settledTask) snapshotSettledBackgroundAgentTasks[key] = settledTask
  }
  terminalReconnectHistoryBoundaries.set(sessionId, {
    ...boundary,
    snapshotActiveBackgroundTaskIds: activeTaskIds,
    snapshotSettledBackgroundAgentTasks,
  })
}

function activeGoalAfterHistoryLoad(
  session: PerSessionState,
  requestedRevision: number,
  restoredActiveGoal: ActiveGoalState | null,
  restoreGoal: boolean,
): ActiveGoalState | null {
  const live = session.activeGoal ?? null
  if (!restoreGoal) return live
  if ((session.activeGoalRevision ?? 0) === requestedRevision) return restoredActiveGoal
  // A team wait carries only the new status. On cold start its objective
  // may still be in the first page or in the later recovery response.
  if (live?.action === 'status' && live.status === 'waiting_team' && !live.objective &&
      restoredActiveGoal?.objective && (session.goalResetRevision ?? 0) <= requestedRevision) {
    return applyGoalEventToActiveGoal(restoredActiveGoal, live, live.updatedAt)
  }
  return live
}

async function loadOlderHistoryPage(
  sessionId: string,
  get: () => ChatStore,
  set: (update: (state: ChatStore) => Partial<ChatStore>) => void,
) {
  const session = get().sessions[sessionId]
  const cursor = session?.historyPage?.nextCursor
  if (!session || !cursor || session.historyPageLoading) return
  const sourceVersion = session.historyPage?.sourceVersion
  const lifecycle = currentHistoryLifecycle(sessionId)
  const controller = new AbortController()
  const isCurrent = () => {
    const page = get().sessions[sessionId]?.historyPage
    return !controller.signal.aborted && isCurrentHistoryLifecycle(sessionId, lifecycle) &&
      page?.nextCursor === cursor && page.sourceVersion === sourceVersion
  }
  historyPageControllers.get(sessionId)?.abort()
  historyPageControllers.set(sessionId, controller)
  set(state => ({ sessions: updateSessionIn(state.sessions, sessionId, () => ({ historyPageLoading: true, historyError: null })) }))
  try {
    const result = await fetchOlderHistoryPage(sessionId, cursor, controller.signal)
    if (!isCurrent() || (result.page && result.page.sourceVersion !== sourceVersion)) return
    set(state => ({ sessions: updateSessionIn(state.sessions, sessionId, current => {
      // Prepend into the single mounted array. Rows already present (a live
      // message that has since been persisted) keep their existing object.
      const known = new Set(current.messages.flatMap(strongHistoryMessageIdentities))
      const older = result.messages.filter(message => !strongHistoryMessageIdentities(message).some(identity => known.has(identity)))
      const messages = older.length ? [...older, ...current.messages] : current.messages
      const page = result.page && current.historyPage
        ? { ...current.historyPage, nextCursor: result.page.nextCursor, hasMore: result.page.hasMore,
            historyComplete: result.page.historyComplete && current.historyPage.previousCursor == null,
            omittedOversizedEntries: (current.historyPage.omittedOversizedEntries ?? 0) + (result.page.omittedOversizedEntries ?? 0) }
        : current.historyPage
      return {
        messages,
        historyPage: page,
        ...cliInputsAfterHistory(current, result.messages),
        historyWindowed: page ? !page.historyComplete : false,
        ...(older.length && current.streamAttemptStartIndex !== undefined
          ? { streamAttemptStartIndex: current.streamAttemptStartIndex + older.length } : {}),
      }
    }) }))
  } catch (error) {
    if (!isCurrent()) return
    set(state => ({ sessions: updateSessionIn(state.sessions, sessionId, () => ({ historyError: describeHistoryLoadError(error) })) }))
  } finally {
    if (historyPageControllers.get(sessionId) === controller) {
      historyPageControllers.delete(sessionId)
      set(state => ({ sessions: updateSessionIn(state.sessions, sessionId, () => ({ historyPageLoading: false })) }))
    }
  }
}

export function approvalConnectionReady(session: PerSessionState | undefined): boolean {
  return session?.connectionState === 'connected' && session.connectionSnapshotReady !== false && !session.awaitingReconnectSync
}

export function getActionablePermission(session: PerSessionState | undefined, requestId: string) {
  if (!approvalConnectionReady(session)) return
  const request = getPendingPermission(session, requestId)
  if (request?.requestId === requestId && !request.submitting && !request.sourceConflict) return request
}

// Plain LAN HTTP also supports getRandomValues.
const newInputAttemptId = () => crypto.getRandomValues(new Uint32Array(4)).join('-')

function restoreRejectedRuntimeSelection(sessionId: string, echo: PendingPermission['runtimeEcho']) {
  const runtime = useSessionRuntimeStore.getState()
  // A later user choice or server confirmation owns a different selection.
  if (!echo || runtime.selections[sessionId] !== echo.selection) return
  if (echo.previous) {
    runtime.setSelection(sessionId, echo.previous)
    if (!isPendingRuntime(echo.previous)) runtime.settleSelection(sessionId)
  } else {
    runtime.clearSelection(sessionId)
  }
}

function sendApproval(
  sessionId: string,
  message: Extract<ClientMessage, { type: 'permission_response' | 'computer_use_permission_response' | 'ask_user_question_activity' }>,
): boolean {
  if (!approvalConnectionReady(useChatStore.getState().sessions[sessionId])) return false
  try {
    wsManager.send(sessionId, message)
    return true
  } catch {
    // The socket closed between the connection check and WebSocket.send.
    return false
  }
}

function sendStop(
  sessionId: string,
  message: Extract<ClientMessage, { type: 'stop_generation' | 'stop_background_task' }>,
  notifyOnFailure = true,
): boolean {
  const session = useChatStore.getState().sessions[sessionId]
  if (session?.connectionState === 'connected' && !session.awaitingReconnectSync) {
    try {
      wsManager.send(sessionId, message)
      return true
    } catch {
      // The socket may have closed before the store received its close event.
    }
  }
  if (notifyOnFailure) useUIStore.getState().addToast({ type: 'error', message: t('chat.stopUnavailable') })
  return false
}

function shouldPrewarmSession(sessionId: string): boolean {
  const knownSession = useSessionStore.getState().sessions.find((session) => session.id === sessionId)
  return knownSession?.messageCount === 0
}

export const useChatStore = create<ChatStore>((setState, get) => {
  let lastViewedSessionId: string | null = null
  useTabStore.subscribe((tabState, previousTabState) => {
    if (tabState.activeTabId === previousTabState.activeTabId) return
    const previousTab = previousTabState.tabs.find(tab => tab.sessionId === previousTabState.activeTabId)
    if (previousTab?.type === 'session') lastViewedSessionId = previousTab.sessionId
  })
  function sameQueue(session: PerSessionState, prior?: PerSessionState) {
    return session.queuedUserMessages === prior?.queuedUserMessages && session.pendingCliInputs === prior?.pendingCliInputs &&
      session.pendingRuntimeAttachment === prior?.pendingRuntimeAttachment && session.pendingRuntimeGuides === prior?.pendingRuntimeGuides
  }
  const set = (update: Partial<ChatStore> | ((state: ChatStore) => Partial<ChatStore>)) => {
    const workspace = getPhoneWorkspace()
    const queueChanges: [string, PerSessionState][] | undefined = workspace ? [] : undefined
    setState((previous) => {
      const patch = typeof update === 'function' ? update(previous) : update
      if (patch === previous || !patch.sessions) return patch
      let sessions = patch.sessions
      const sessionCount = Math.max(1, Object.keys(sessions).length)
      const budget = Math.min(2 * 1024 * 1024, Math.floor(16 * 1024 * 1024 / sessionCount))
      const terminalLimit = Math.min(CHAT_TERMINAL_ACTIVITY_MAX_PER_SESSION, Math.floor(CHAT_TERMINAL_ACTIVITY_MAX_TOTAL / (2 * sessionCount)))
      for (const [id, session] of Object.entries(sessions)) {
        if (queueChanges && !sameQueue(session, previous.sessions[id])) queueChanges.push([id, session])
        // Only activity projections are trimmed here. The transcript is one
        // array the timeline mounts whole; rows are never evicted from under a
        // visible tab — that eviction is what produced the scroll jumps.
        const activityBudget = Math.floor(budget / 8)
        const tasks = boundActivityText(session.backgroundAgentTasks, activityBudget, terminalLimit)
        const notifications = boundActivityText(session.agentTaskNotifications, activityBudget, terminalLimit)!
        if (tasks === session.backgroundAgentTasks && notifications === session.agentTaskNotifications) continue
        if (sessions === patch.sessions) sessions = { ...sessions }
        sessions[id] = { ...session, backgroundAgentTasks: tasks, agentTaskNotifications: notifications }
      }
      // Bound the aggregate across tabs. Evict oldest-inserted idle caches;
      // re-entry uses the ordinary cold history path on the existing
      // connection and preserves runtime state.
      const tabState = useTabStore.getState()
      const activeTab = tabState.tabs.find(tab => tab.sessionId === tabState.activeTabId)
      const activeIds = new Set([tabState.activeTabId, activeTab?.sourceSessionId, activeTab?.workbenchSessionId, activeTab?.teamLeadSessionId])
      // Keep the chat the user just left warm while a non-chat page is open.
      // Other idle tabs remain eligible, and closing this tab releases it.
      if (activeTab?.type !== 'session' && tabState.tabs.some(tab => tab.type === 'session' && tab.sessionId === lastViewedSessionId)) {
        activeIds.add(lastViewedSessionId)
      }
      const cacheSizes = new Map(Object.entries(sessions).map(([id, session]) => [id, historyCacheBytes(session)]))
      let retainedBytes = [...cacheSizes.values()].reduce((total, bytes) => total + bytes, 0)
      if (retainedBytes > CHAT_HISTORY_CACHE_BYTES) {
        for (const [id, session] of Object.entries(sessions)) {
          if (retainedBytes <= CHAT_HISTORY_CACHE_BYTES) break
          if (activeIds.has(id) || session.chatState !== 'idle' || session.historyHydrated !== true || session.historyStatus !== 'ready' ||
            session.historyBootstrapDisabled || session.historyPageLoading || session.historyRecoveryStatus === 'loading' ||
            session.awaitingReconnectSync || session.preHydrationSocketGapPending || session.isPreparingTurn ||
            session.streamingText || session.streamingToolInput || session.activeToolUseId || session.activeThinkingId ||
            session.pendingPermission || session.pendingComputerUsePermission ||
            Object.keys(session.pendingPermissions ?? {}).length || Object.keys(session.pendingComputerUsePermissions ?? {}).length ||
            session.queuedUserMessages?.length ||
            Object.values(session.backgroundAgentTasks ?? {}).some(task => task.status === 'running')) continue
          const prior = previous.sessions[id]
          if ((historyLoadsInFlight.has(id) || historyReloadControllers.has(id)) && session.messages === prior?.messages) continue
          // historyHydrated can describe an earlier turn. message_complete
          // marks idle before REST has caught up, so only evict rows that are
          // still the exact durable objects the last history load produced.
          const durable = durableHistoryRows.get(id)
          if (!durable || session.messages.some(message => !durable.has(message))) continue
          if (!cacheSizes.get(id)) continue
          if (sessions === patch.sessions) sessions = { ...sessions }
          sessions[id] = {
            ...session,
            messages: [], historyPage: undefined,
            historyHydrated: false, historyStatus: 'idle', historyError: null,
            historyWindowed: false,
          }
          durableHistoryRows.delete(id)
          retainedBytes -= cacheSizes.get(id)!
        }
      }
      return sessions === patch.sessions ? patch : { ...patch, sessions }
    })
    if (workspace && queueChanges?.length && workspace === getPhoneWorkspace()) {
      // A synchronous subscriber can already have published a newer queue.
      for (const [id, session] of queueChanges) {
        const current = get().sessions[id]
        if (current && sameQueue(current, session)) {
          const queue = phoneRecoveryQueue(id, current)
          // An editor can stay open after its original text was accepted.
          const accepted = current.queuedEdit?.originalAccepted && current.queuedEdit.id
          workspace.saveQueue(id, accepted ? queue.filter(item => item.id !== accepted) : queue)
        }
      }
    }
  }
  // A synchronous bridge exception can follow a successful native write.
  // Keep the exact queue entry for review instead of releasing it next idle.
  function uncertainQueueWrite(
    sessionId: string,
    id: string,
    workspace: PhoneWorkspace | null,
    owner: AbortSignal,
    frame: Extract<ClientMessage, { type: 'user_message' }>,
  ): false {
    if (owner.aborted || workspace !== getPhoneWorkspace()) return false
    const session = get().sessions[sessionId]
    const entry = session?.queuedUserMessages?.find(item => item.id === id)
    if (!session || !entry) return false
    const sameInput = entry.content === frame.content && entry.attachments === frame.attachments
    const runtimeId = sameInput && (frame.guideId ?? frame.attachmentRequestId)
    const paused: QueuedUserMessage = {
      ...entry, paused: true, delivery: sameInput ? 'uncertain' : undefined, cliRefusal: undefined,
      id: runtimeId || entry.id,
      interruptedCli: session.antigravity?.state === 'active' ? undefined : true,
    }
    if (frame.clientMessageId && sameInput) phoneInputIds.set(paused, frame.clientMessageId)
    if (runtimeId) {
      // ACP acknowledges its wire request, which may differ from the local
      // queue key. Move the associated note before publishing the new key.
      useWorkspaceChatContextStore.getState().updateReviewNotes(sessionId, note => note.queueId === entry.id
        ? { ...note, queueId: runtimeId, deliveryId: runtimeId, messageUuid: undefined,
            status: 'unknown', turnOutcome: 'unknown', updatedAt: Date.now() }
        : note)
      if (!isCurrentPromptHost(owner, workspace)) return false
    }
    set(state => ({
      sessions: updateSessionIn(state.sessions, sessionId, current => ({
        queuedUserMessages: current.queuedUserMessages?.map(item => item === entry ? paused : item),
      })),
    }))
    useUIStore.getState().addToast({ type: 'warning', message: t('teams.memberDeliveryUnknown') })
    return false
  }

  const deliveryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  function stopDeliveryCheck(sessionId: string) {
    clearTimeout(deliveryTimers.get(sessionId))
    deliveryTimers.delete(sessionId)
  }

  function queryDelivery(sessionId: string) {
    stopDeliveryCheck(sessionId)
    const session = get().sessions[sessionId]
    const delivery = session?.nativeDelivery
    if (!delivery || delivery.recovered || !awaitingDelivery(delivery) || session.connectionState !== 'connected' || !usesNativeAgent(session)) return
    const { messageUuid } = delivery
    set(state => ({ sessions: updateSessionIn(state.sessions, sessionId, () => ({
      nativeDelivery: { ...delivery, queried: true, state: delivery.state === 'pending' ? 'unknown' : delivery.state },
    })) }))
    try {
      wsManager.send(sessionId, { type: 'get_native_delivery', messageUuid })
    } catch {
      // The next connected socket will query this id again.
    }
  }

  function scheduleDeliveryCheck(sessionId: string, messageUuid: string, delay: number) {
    stopDeliveryCheck(sessionId)
    deliveryTimers.set(sessionId, setTimeout(() => {
      deliveryTimers.delete(sessionId)
      if (get().sessions[sessionId]?.nativeDelivery?.messageUuid === messageUuid) queryDelivery(sessionId)
    }, delay))
  }

  function releaseSessionConnection(id: string) {
    const session = get().sessions[id]
    session?.pendingStop?.finish(t('chat.stopUnavailable'))
    if (session?.elapsedTimer) clearInterval(session.elapsedTimer)
    clearPendingToolInputDelta(id)
    clearPendingTaskToolUseIds(id)
    clearPendingToolParentUseIds(id)
    wsManager.disconnect(id)
  }

  subscribeConnection(() => {
    const local = isDesktopRuntime()
    const sessions = { ...get().sessions }
    const drafts = { ...get().askUserQuestionDrafts }
    const ids = new Set([
      ...Object.keys(sessions), ...historyLoadsInFlight.keys(), ...historyReloadControllers.keys(),
      ...historyRecoveryControllers.keys(), ...historyPageControllers.keys(), ...collaborationHistoryRefreshTimers.keys(),
    ])
    for (const id of ids) {
      const session = sessions[id]
      const boundary = terminalReconnectHistoryBoundaries.get(id)
      const lifecycleGeneration = advanceHistoryLifecycle(id)
      stopDeliveryCheck(id)
      if (!session) continue
      if (local) retainUnconfirmedPrompts(session)
      // Even sessions whose history belongs to another store need a fresh
      // approval snapshot before a reused request ID becomes actionable.
      if (isSideChatSession(id) || useTeamStore.getState().getMemberBySessionId(id)) {
        if (local) sessions[id] = {
          ...session, connectionSnapshotReady: false, runtimeApprovals: undefined,
          ...EMPTY_RUNTIME_CONFIRMATION, runtimeRequestIds: undefined,
        }
        continue
      }
      // Electron may just have rediscovered its own sidecar. Keep the visible
      // transcript and socket reconnect state, but retire the interrupted reads.
      if (local) {
        if (boundary) terminalReconnectHistoryBoundaries.set(id, { ...boundary, lifecycleGeneration })
        sessions[id] = {
          ...session, connectionSnapshotReady: false, runtimeApprovals: undefined,
          ...EMPTY_RUNTIME_CONFIRMATION, runtimeRequestIds: undefined,
          nativeDelivery: undefined, historyPageLoading: false,
          historyStatus: session.historyStatus === 'loading' ? 'idle' : session.historyStatus,
          historyRecoveryStatus: session.historyRecoveryStatus === 'loading' ? 'incomplete' : session.historyRecoveryStatus,
        }
        continue
      }
      clearPendingDelta(id)
      releaseSessionConnection(id)
      useCLITaskStore.getState().clearTasks(id)
      useWorkflowStore.getState().clearSession(id)
      durableHistoryRows.delete(id)
      delete sessions[id]
      delete drafts[id]
    }
    if (ids.size) set({ sessions, askUserQuestionDrafts: drafts })
  })

  function applyGenerationStop(sessionId: string) {
    const bufferedText = consumePendingDelta(sessionId)
    clearPendingToolInputDelta(sessionId)
    clearPendingTaskToolUseIds(sessionId)
    clearPendingToolParentUseIds(sessionId)
    let hasRunningBackgroundAgents = false
    set((s) => {
      const session = s.sessions[sessionId]
      if (!session) return s
      hasRunningBackgroundAgents = hasRunningBackgroundTasks(session.backgroundAgentTasks)
      if (session.elapsedTimer) clearInterval(session.elapsedTimer)
      const stoppingBackgroundTaskIds = { ...session.stoppingBackgroundTaskIds }
      for (const task of Object.values(session.backgroundAgentTasks ?? {})) {
        if (isCancellableSubagentTask(task)) {
          stoppingBackgroundTaskIds[task.taskId] = true
        }
      }
      const pendingAssistantText = `${session.streamingText}${bufferedText}`
      const messagesWithFlushedText = pendingAssistantText.trim()
        ? appendAssistantTextMessage(session.messages, pendingAssistantText, Date.now(), undefined, session.streamingMessageUuid)
        : session.messages
      const stoppedMessages = pendingAssistantText.trim()
        ? [...messagesWithFlushedText, {
            id: nextId(),
            type: 'system' as const,
            content: t('chat.generationStopped'),
            generationStopped: true,
            timestamp: Date.now(),
          }]
        : messagesWithFlushedText
      return {
        sessions: {
          ...s.sessions,
          [sessionId]: {
            ...session,
            messages: markPendingToolUseMessagesStopped(stoppedMessages),
            pendingQueuedMessageId: undefined,
            pendingCliInputs: getPhoneWorkspace() ? session.pendingCliInputs : undefined,
            cliRefusalPendingIdle: undefined,
            ...EMPTY_GENERATION,
            chatState: 'idle',
            promptSuggestion: null,
            ...EMPTY_TOOL_STREAM,
            activeThinkingId: null,
            ...EMPTY_TEXT_STREAM,
            statusVerb: '',
            pendingPermission: null,
            pendingPermissions: {},
            ...retireRuntimeApprovals(session),
            pendingComputerUsePermission: null,
            pendingComputerUsePermissions: {},
            apiRetry: null,
            streamingFallback: null,
            stoppingBackgroundTaskIds,
            stopAllSubagentsRequested: true,
            pendingStop: undefined,
            stopTurnId: null,
            elapsedTimer: null,
          },
        },
      }
    })
    useTabStore.getState().updateTabStatus(sessionId, hasRunningBackgroundAgents ? 'running' : 'idle')
  }

  return ({
  applyBoundedUpdate: set,
  markHistoryRowsDurable,
  sessions: {},
  askUserQuestionDrafts: {},

  setAskUserQuestionDraft: (sessionId, toolUseId, draft) => {
    set((state) => {
      const forSession = { ...(state.askUserQuestionDrafts[sessionId] ?? {}) }
      // The card writes on every mount, so an unfinished card must not leave an
      // entry behind for every question the user never touched.
      const isEmpty = Object.keys(draft.selections).length === 0 &&
        Object.keys(draft.freeTexts).length === 0 &&
        Object.keys(draft.images ?? {}).length === 0 &&
        !draft.pendingAction &&
        !draft.sentAsMessage &&
        !draft.handedOff
      if (isEmpty) {
        delete forSession[toolUseId]
      } else {
        forSession[toolUseId] = draft
      }
      return {
        askUserQuestionDrafts: { ...state.askUserQuestionDrafts, [sessionId]: forSession },
      }
    })
  },

  clearAskUserQuestionDraft: (sessionId, toolUseId) => {
    set((state) => {
      const forSession = state.askUserQuestionDrafts[sessionId]
      if (!forSession || !(toolUseId in forSession)) return {}
      const next = { ...forSession }
      delete next[toolUseId]
      return {
        askUserQuestionDrafts: { ...state.askUserQuestionDrafts, [sessionId]: next },
      }
    })
  },

  getSession: (sessionId) => get().sessions[sessionId] ?? createDefaultSessionState(sessionId),

  connectToSession: (sessionId, options) => {
    if (isSideChatSession(sessionId)) options = { ...options, minimalBootstrap: true }
    if (!options?.minimalBootstrap) {
      void useCLITaskStore.getState().fetchSessionTasks(sessionId)
    }

    const existing = get().sessions[sessionId]
    if (existing && existing.connectionState !== 'disconnected') {
      const enableHistoryBootstrap =
        existing.historyBootstrapDisabled === true &&
        options?.minimalBootstrap !== true
      if (enableHistoryBootstrap) {
        set((state) => ({
          sessions: updateSessionIn(state.sessions, sessionId, () => ({
            historyBootstrapDisabled: false,
          })),
        }))
      }
      // Automatic reconnect owns history selection until sync_state arrives.
      // A sidebar/navigation re-entry in this window must not start a second,
      // pre-snapshot request.
      if (
        existing.awaitingReconnectSync === true &&
        existing.preHydrationSocketGapPending !== true
      ) return
      if (
        existing.historyHydrated !== true &&
        (existing.historyStatus === 'idle' || existing.historyStatus === 'error') &&
        (enableHistoryBootstrap || existing.historyBootstrapDisabled !== true) &&
        !options?.minimalBootstrap
      ) {
        void get().loadHistory(sessionId)
      }
      return
    }

    advanceHistoryLifecycle(sessionId)

    // A desktop tab can reopen a bound session before its owner snapshot arrives.
    // Keep the CLI selection local until a CLI turn actually needs it.
    const local = isDesktopRuntime()
    const deferRuntimeConfig = unavailableCliRoute(sessionId) || (local && !options?.minimalBootstrap &&
      !sessionId.startsWith('__') && !useTeamStore.getState().getMemberBySessionId(sessionId))
    set((s) => ({
      sessions: {
        ...s.sessions,
        [sessionId]: {
          ...createDefaultSessionState(),
          connectionState: 'connecting',
          deferRuntimeConfig,
          ...(usesNativeAgent(existing) && { nativeAgent: { ...existing?.nativeAgent, state: 'syncing' as const } }),
          ...(options?.engine === 'antigravity' && { antigravity: { state: 'active' as const } }),
          connectionSnapshotReady: false,
          messages: existing?.messages ?? [],
          // A new connection lifecycle may have durable transcript rows that
          // were persisted while this renderer was offline. Keep the visible
          // cache, but require one lossless durable backfill for this lifecycle.
          historyHydrated: isSideChatSession(sessionId),
          phoneMutationPending: existing?.phoneMutationPending,
          ...(isSideChatSession(sessionId) ? { historyStatus: 'ready' as const } : {}),
          awaitingReconnectSync: false,
          preHydrationSocketGapPending: false,
          historyBootstrapDisabled: options?.minimalBootstrap === true,
          activeGoal: existing?.activeGoal ?? null,
          ...(existing && pendingSubmissions(existing, 'reconnect')),
          retiredPermissionInstances: existing?.retiredPermissionInstances,
          nativeDelivery: existing?.nativeDelivery,
          composerDraft: existing?.composerDraft ?? null,
          composerExpertise: existing?.composerExpertise,
          composerPrefill: existing?.composerPrefill ?? null,
          repositoryLaunchDraft: existing?.repositoryLaunchDraft ?? null,
          isSwitchingProject: existing?.isSwitchingProject,
          isPreparingTurn: existing?.isPreparingTurn ?? false,
          // The phone persists only the tail after an edited original is
          // accepted. The retained editor still needs its in-memory source.
          queuedUserMessages: existing?.queuedEdit?.originalAccepted
            ? existing.queuedUserMessages
            : getPhoneWorkspace()?.getQueue(sessionId) ?? existing?.queuedUserMessages ?? [],
          queuedEdit: existing?.queuedEdit,
          backgroundAgentTasks: existing?.backgroundAgentTasks ?? {},
          agentTaskNotifications: existing?.agentTaskNotifications ?? {},
        },
      },
    }))

    const owner = connectionSignal()
    wsManager.clearHandlers(sessionId)
    wsManager.connect(sessionId)
    wsManager.onConnectionState(sessionId, (connectionState) => {
      if (owner.aborted && !local) return
      const currentSession = get().sessions[sessionId]
      if (!currentSession) return
      if (connectionState !== 'connected') {
        if (currentSession.connectionState === 'connected') retainUnconfirmedPrompts(currentSession)
        currentSession.pendingStop?.finish(t('chat.stopUnavailable'))
      }
      if (connectionState === 'reconnecting' || connectionState === 'disconnected') {
        stopDeliveryCheck(sessionId)
        // The receipt may have been lost. Do not replay the selection on the next socket.
        useSessionCliRuntimeStore.getState().fail(sessionId)
      }
      const currentBoundary = terminalReconnectHistoryBoundaries.get(sessionId)
      const hasCurrentReconnectBoundary =
        currentBoundary?.lifecycleGeneration === currentHistoryLifecycle(sessionId)
      const reconnectSnapshotGapContinued =
        connectionState === 'reconnecting' &&
        currentSession.connectionState === 'connected' &&
        currentSession.awaitingReconnectSync === true
      const preHydrationSocketGapStarted =
        connectionState === 'reconnecting' &&
        (
          currentSession.connectionState === 'connecting' ||
          currentSession.connectionState === 'connected'
        ) &&
        currentSession.awaitingReconnectSync !== true &&
        currentSession.historyHydrated !== true &&
        !hasCurrentReconnectBoundary
      const automaticReconnectStarted =
        connectionState === 'reconnecting' &&
        currentSession.connectionState === 'connected' &&
        !reconnectSnapshotGapContinued &&
        !preHydrationSocketGapStarted
      if (preHydrationSocketGapStarted) {
        // Freeze the pre-gap cache immediately, before connected clients can
        // enqueue user/error rows while sync_state is still in flight. Keep
        // the current lifecycle alive so its first cold REST remains useful.
        ensureTerminalReconnectHistoryBoundary(sessionId, currentSession, {
          activated: false,
          preHydrationGap: true,
        })
      }
      if (automaticReconnectStarted) {
        const pendingTerminalBoundary = hasCurrentReconnectBoundary
          ? currentBoundary
          : undefined
        const nextLifecycleGeneration = advanceHistoryLifecycle(sessionId)
        if (pendingTerminalBoundary) {
          const taskStoreAtReconnect = useCLITaskStore.getState()
          terminalReconnectHistoryBoundaries.set(sessionId, {
            ...pendingTerminalBoundary,
            lifecycleGeneration: nextLifecycleGeneration,
            latestTerminalBoundaryCaptured: false,
            // Foreground transcript rows produced since an earlier failed
            // reconnect are now pre-disconnect state too. A later terminal
            // snapshot may replace them from durable history, while user,
            // error, goal, and background rows remain losslessly preserved.
            baselineMessagesById: new Map([
              ...pendingTerminalBoundary.baselineMessagesById,
              ...currentSession.messages
                .filter(isReconnectDiscardableForegroundMessage)
                .map((message) => [message.id, message] as const),
            ]),
            latestTerminalBaselineMessagesById: new Map([
              ...pendingTerminalBoundary.latestTerminalBaselineMessagesById,
              ...currentSession.messages
                .filter((message) =>
                  isReconnectDiscardableForegroundMessage(message) ||
                  message.type === 'goal_event')
                .map((message) => [message.id, message] as const),
            ]),
            // Background activity present before this newest gap is no longer
            // a live overlay for the next durable snapshot. Only activity that
            // mutates after this reconnect boundary may win per record.
            baselineBackgroundAgentTasks: currentSession.backgroundAgentTasks ?? {},
            baselineAgentTaskNotifications: currentSession.agentTaskNotifications,
            snapshotActiveBackgroundTaskIds: null,
            snapshotSettledBackgroundAgentTasks: {},
            latestReconnectTokenUsage: currentSession.tokenUsage,
            latestReconnectActiveGoalRevision:
              currentSession.activeGoalRevision ?? 0,
            latestReconnectTaskStoreSessionId: taskStoreAtReconnect.sessionId,
            latestReconnectTasks: taskStoreAtReconnect.tasks,
            latestReconnectReloadCompletionGeneration:
              historyReloadCompletionGenerations.get(sessionId) ?? 0,
          })
        } else {
          // Freeze the pre-disconnect cache before any messages from the new
          // socket can arrive. The subsequent durable backfill may replace
          // these rows, but must preserve user/error/progress rows received
          // between reconnecting and sync_state.
          ensureTerminalReconnectHistoryBoundary(sessionId, currentSession, {
            activated: false,
          })
        }
      }
      if (
        automaticReconnectStarted ||
        preHydrationSocketGapStarted ||
        reconnectSnapshotGapContinued
      ) {
        // Raw streaming buffers cannot be replayed safely across a socket gap.
        // Durable history restores completed output after sync_state. A first
        // handshake failure does not advance the history lifecycle here: its
        // normal cold REST remains useful even while the socket is unavailable.
        clearPendingDelta(sessionId)
        clearPendingToolInputDelta(sessionId)
        clearPendingTaskToolUseIds(sessionId)
        clearPendingToolParentUseIds(sessionId)
      }
      set((s) => ({
        sessions: updateSessionIn(s.sessions, sessionId, (session) => ({
          connectionState,
          connectionSnapshotReady: false,
          inputAttemptIds: false,
          runtimeApprovals: undefined,
          ...(connectionState !== 'connected' && {
            ...EMPTY_RUNTIME_CONFIRMATION, runtimeRequestIds: undefined,
            browserActivities: undefined, ...recoverRuntimeInputs(session),
            // Only buffered prompts transfer to the next socket. A lost
            // connection before the thinking status leaves a write uncertain.
            pendingCliInputs: session.pendingCliInputs?.filter(input => wsManager.isQueuedInput(sessionId, input.id)),
            ...interruptedPhoneInputs(sessionId, session),
            cliRefusalPendingIdle: undefined,
            ...EMPTY_GENERATION,
            pendingStop: undefined, stopTurnId: undefined,
          }),
          ...(connectionState !== 'connected' && session.nativeAgent && {
            nativeAgent: usesNativeAgent(session) ? { ...session.nativeAgent, state: 'syncing' as const } : undefined,
            nativeStopPending: false,
          }),
          ...(connectionState !== 'connected' && session.antigravity?.state === 'pending'
            ? { antigravity: { state: 'failed' as const } } : {}),
          ...(automaticReconnectStarted
            ? {
                historyStatus: 'idle' as const,
                historyHydrated: false,
                historyPageLoading: false,
                historyError: null,
                awaitingReconnectSync: true,
                preHydrationSocketGapPending: false,
                scheduledTaskTurn: undefined,
                ...EMPTY_TEXT_STREAM,
                streamingToolInput: '',
              }
            : preHydrationSocketGapStarted
              ? {
                  awaitingReconnectSync: true,
                  preHydrationSocketGapPending: true,
                }
              : reconnectSnapshotGapContinued
                ? {
                    // This socket also died before its authoritative snapshot.
                    // Do not concatenate already-flushed partials with a
                    // replay from the next transport attempt.
                    ...EMPTY_TEXT_STREAM,
                    streamingToolInput: '',
                  }
                : {}),
          stoppingBackgroundTaskIds:
            connectionState === 'connected' || session.stopAllSubagentsRequested
              ? session.stoppingBackgroundTaskIds
              : {},
        })),
      }))
      if (connectionState === 'connected') queryDelivery(sessionId)
    })
    wsManager.onMessage(sessionId, (msg) => {
      if (owner.aborted && (!local || msg.type === 'native_delivery' || msg.type === 'native_agent_session' ||
          (msg.type === 'user_message_replay' && usesNativeAgent(get().sessions[sessionId])))) return
      if (msg.type === 'connected') {
        set((s) => ({ sessions: updateSessionIn(s.sessions, sessionId, () => ({
          connectionState: 'connected',
          connectionSnapshotReady: false,
        })) }))
      }
      get().handleServerMessage(sessionId, msg)
    })

    const runtimeSelection = useSessionRuntimeStore.getState().selections[sessionId]
    // An optimistic plan selection must not become a separate config write on reopen.
    if (!deferRuntimeConfig && runtimeSelection && options?.applyRuntimeSelection !== false &&
        !listPendingPermissions(existing).some(request => request.submitting && request.runtimeEcho?.selection === runtimeSelection)) {
      get().setSessionRuntime(sessionId, runtimeSelection)
    }
    if (
      !deferRuntimeConfig && options?.prewarm !== false &&
      !sessionId.startsWith('__') &&
      !useTeamStore.getState().getMemberBySessionId(sessionId) &&
      shouldPrewarmSession(sessionId)
    ) {
      wsManager.send(sessionId, { type: 'prewarm_session' })
    }

    if (!options?.minimalBootstrap || isSideChatSession(sessionId)) {
      if (!options?.minimalBootstrap) get().loadHistory(sessionId)
      sessionsApi.getSlashCommands(sessionId)
        .then(({ commands }) => {
          if (!owner.aborted && get().sessions[sessionId]) {
            set((s) => ({ sessions: updateSessionIn(s.sessions, sessionId, () => ({ slashCommands: commands })) }))
          }
        })
        .catch(() => {
          if (!owner.aborted && get().sessions[sessionId]) {
            set((s) => ({ sessions: updateSessionIn(s.sessions, sessionId, () => ({ slashCommands: [] })) }))
          }
        })
    }
  },

  disconnectSession: (sessionId, options) => {
    const workspace = getPhoneWorkspace()
    const owner = connectionSignal()
    stopDeliveryCheck(sessionId)
    if (pendingDeltaBySession.has(sessionId)) {
      const text = consumePendingDelta(sessionId)
      set((s) => ({ sessions: updateSessionIn(s.sessions, sessionId, (sess) => ({ streamingText: sess.streamingText + text })) }))
      if (workspace && !isCurrentPromptHost(owner, workspace)) return
    }
    advanceHistoryLifecycle(sessionId)
    if (workspace && !isCurrentPromptHost(owner, workspace)) return
    releaseSessionConnection(sessionId)
    if (workspace && !isCurrentPromptHost(owner, workspace)) return
    if (options?.keepTranscript) {
      // connectToSession reopens a disconnected session on top of this cache.
      const session = get().sessions[sessionId]
      if (session) retainUnconfirmedPrompts(session)
      set((s) => ({
        sessions: updateSessionIn(s.sessions, sessionId, current => ({
          connectionState: 'disconnected',
          ...EMPTY_RUNTIME_CONFIRMATION, runtimeRequestIds: undefined, pendingStop: undefined,
          pendingCliInputs: undefined,
          stopTurnId: undefined,
          connectionSnapshotReady: false,
          runtimeApprovals: undefined,
          ...recoverRuntimeInputs(current),
          ...interruptedPhoneInputs(sessionId, current),
          ...EMPTY_GENERATION,
          elapsedTimer: null,
        })),
      }))
      return
    }
    set((s) => {
      const { [sessionId]: _, ...rest } = s.sessions
      const { [sessionId]: _drafts, ...remainingDrafts } = s.askUserQuestionDrafts
      return { sessions: rest, askUserQuestionDrafts: remainingDrafts }
    })
  },

  sendMessage: (sessionId, content, attachments, options) => {
    const sendOwner = connectionSignal()
    const lifecycle = currentHistoryLifecycle(sessionId)
    const workspace = getPhoneWorkspace()
    const current = get().sessions[sessionId]
    if (isEngineUnresolved(current)) return false
    // A manual retry of a phone's first turn must not enter the offline queue.
    if (current?.composerDraft?.phoneFirstTurn && !promptConnectionReady(sessionId)) return reportSendFailure()
    const native = current?.nativeAgent?.state === 'active'
    const member = useTeamStore.getState().getMemberBySessionId(sessionId)
    const isMemberSession = !!member
    const subagentTab = useTabStore.getState().tabs.find(
      (tab) => tab.sessionId === sessionId && tab.type === 'subagent',
    )
    const isSubagentSession = Boolean(
      subagentTab?.sourceSessionId && subagentTab.subagentToolUseId,
    )
    const isDirectAgentSession = isMemberSession || isSubagentSession
    const queued = options?.queuedMessage
    const queuedLifecycle = queued && currentHistoryLifecycle(sessionId)
    const recovered = queued?.recoveredFromRewind
      ? current?.queuedUserMessages?.find(row => row.id === queued.id && row.recoveredFromRewind)
      : undefined
    if (queued?.recoveredFromRewind && (!recovered || isDirectAgentSession || native)) return false
    if (options?.expertise?.ids.length && (isDirectAgentSession || !supportsSessionExpertise(sessionId, current))) {
      useUIStore.getState().addToast({ type: 'error', message: t('expertise.unavailable') })
      return false
    }
    const frame = native
      ? { ...userMessageFrame(content), nativeMessageUuid: randomRequestId() }
      : userMessageFrame(content, attachments, options?.sessionReferences, options?.ultracode, options?.expertise, options?.selectedCommand)
    const runtime = !native && !isDirectAgentSession && current?.antigravity?.state === 'active'
    if (!native && !runtime && !isDirectAgentSession && unavailableCliRoute(sessionId)) {
      return reportUnavailableCliRoute(sessionId)
    }
    if (!native && !runtime && !isDirectAgentSession) {
      const requestId = confirmedAccountRequest(current, useSessionRuntimeStore.getState().selections[sessionId])
      if (requestId) frame.runtimeRequestId = requestId
    }
    const cliPrompt = !native && !runtime && !isDirectAgentSession && !content.trimStart().startsWith('/')
    const prepared = options?.preparedCliInput
    const origin = prepared && preparedCliInputs.get(prepared)
    if (prepared) {
      preparedCliInputs.delete(prepared)
      if (!cliPrompt || !origin || origin.sessionId !== sessionId || origin.content !== content ||
          !approvalConnectionReady(current) || !wsManager.isConnected(sessionId) || current !== get().sessions[sessionId] ||
          !isCurrentRewindHost(origin.host) || !isCurrentHistoryLifecycle(sessionId, origin.lifecycle)) return false
      frame.clientMessageId = prepared.clientMessageId
    } else if (cliPrompt && !(options && 'preparedCliInput' in options)) {
      frame.clientMessageId = wsManager.createClientMessageId?.(sessionId)
    }
    if (runtime && attachments?.length) frame.attachmentRequestId = randomRequestId()
    if (!isDirectAgentSession && !checkUserMessageBudget(frame, native ? 4 : undefined)) return false
    if (native) {
      if (!isDesktopRuntime() || isDirectAgentSession || current.chatState !== 'idle' || current.awaitingReconnectSync ||
          current.connectionState !== 'connected' || !wsManager.isConnected(sessionId) || !content.trim() ||
          content.trimStart().startsWith('/') || attachments?.length || options?.displayAttachments?.length ||
          options?.sessionReferences?.length || options?.ultracode || options?.hideDisplayContent ||
          (options?.displayContent && options.displayContent !== content)) return false
      // Only record the optimistic row after a successful transport write.
      try {
        wsManager.send(sessionId, frame)
      } catch {
        useUIStore.getState().addToast({ type: 'error', message: t('settings.runtime.native.unavailable') })
        return false
      }
    }
    const recovery = recovered || origin ? {
      paused: true, recoveredFromRewind: true as const,
      [rewindHost]: recovered?.[rewindHost] ?? origin?.host,
    } : undefined
    // A socket check or CLI configuration write can synchronously replace
    // the draft, retire its host or start another turn.
    const claimRecovery = recovered && (() => {
      if (!promptConnectionReady(sessionId)) return false
      const session = get().sessions[sessionId]
      if (!session?.queuedUserMessages?.includes(recovered) || (session.antigravity?.state === 'active') !== runtime ||
          !canSendQueueEntry(sessionId, session, recovered)) return false
      submittedInputs.add(recovered)
      return true
    })
    // A phone draft or queued prompt must never enter the reconnect backlog.
    const onUnknown = queued && (workspace || recovered)
      ? () => uncertainQueueWrite(sessionId, queued.id, workspace, sendOwner, frame)
      : undefined
    // A synchronous connection check can receive a native invalidation after
    // completion selected this row but before the bridge writes the frame.
    const beforeWrite = claimRecovery ?? (workspace && queuedLifecycle !== undefined
      ? () => promptConnectionReady(sessionId) && isCurrentPromptHost(sendOwner, workspace) &&
          isCurrentHistoryLifecycle(sessionId, queuedLifecycle)
      : undefined)
    if (runtime && !sendRuntimeFrame(sessionId, frame, onUnknown, beforeWrite)) return false
    const cli = !isDirectAgentSession && !runtime && !native
    const stored = cli ? useSessionRuntimeStore.getState().selections[sessionId] : undefined
    const selection = !cli ? undefined : stored ? reconcileProviderRuntimeSelection(sessionId, stored) : implicitCliSelection(sessionId)
    const configure = selection && (selection !== stored || current?.deferRuntimeConfig)
    if (selection && selection !== stored) useSessionRuntimeStore.getState().setSelection(sessionId, selection)
    const stillOwnsInput = () => !sendOwner.aborted && workspace === getPhoneWorkspace() &&
      isCurrentHistoryLifecycle(sessionId, lifecycle) && useSessionRuntimeStore.getState().selections[sessionId] === selection
    if (cli && !stillOwnsInput()) return false
    const protectedChoice = selection && needsRuntimeReceipt(sessionId, selection) ? selection : undefined
    if (protectedChoice && !confirmedAccountRequest(current, protectedChoice)) {
      // A legacy host may accept a deleted provider by silently switching to a
      // different one. Keep the original input editable until its exact route
      // is confirmed, even when both providers serve a model of the same name.
      if (!current || sendOwner.aborted) return false
      if (unavailableCliRoute(sessionId, protectedChoice)) return reportUnavailableCliRoute(sessionId)
      const pending = current.awaitingRuntime?.selection === protectedChoice && current.awaitingRuntime.message
      if (pending && current.queuedUserMessages?.includes(pending) && pending.id !== queued?.id) return false
      // Rewind and phone drafts already have an owner and a recovery path.
      if (workspace || origin || recovered || current.queuedEdit) {
        sendCliRuntimeConfig(sessionId, protectedChoice)
        return false
      }
      const rowId = queued?.id ?? get().queueUserMessage(sessionId, {
        content, attachments, displayContent: options?.displayContent ?? content,
        displayAttachments: options?.displayAttachments, hideDisplayContent: options?.hideDisplayContent,
        selectedCommand: frame.selectedCommand, sessionReferences: options?.sessionReferences,
        composer: options?.composer, ultracode: options?.ultracode, expertise: options?.expertise, paused: true,
      })
      let row = get().sessions[sessionId]?.queuedUserMessages?.find(item => item.id === rowId)
      if (!row) return false
      if (!row.paused) {
        row = { ...row, paused: true }
        const held = row
        set(state => ({
          sessions: updateSessionIn(state.sessions, sessionId, session => ({
            queuedUserMessages: session.queuedUserMessages?.map(item => item.id === rowId ? held : item),
          })),
        }))
      }
      try {
        sendCliRuntimeConfig(sessionId, protectedChoice, row)
      } catch {
        reportSendFailure()
      }
      // A newly typed prompt is now owned by the visible queue. A queue
      // action only reports success when its body has actually been written.
      return queued ? false : undefined
    }
    const writeBeforeCommit = cli && Boolean(queued || workspace || protectedChoice)
    const firstDraft = !queued && frame.clientMessageId ? workspace?.getPendingFirstDraft(sessionId) : undefined
    const firstSend = firstDraft && !firstDraft.pendingFirstUuid && !workspace?.isRecoveredDraft(firstDraft) && !phoneInputIds.has(firstDraft) &&
      (typeof firstDraft.pendingFirstSend === 'string' ? firstDraft.pendingFirstSend : firstDraft.input.trim()) === content
    let unconfirmed: { error: unknown } | undefined
    if (writeBeforeCommit) {
      try {
        if (!wsManager.isConnected(sessionId) || !promptConnectionReady(sessionId)) return reportSendFailure()
        if (configure) sendCliRuntimeConfig(sessionId, selection)
        // Runtime selection publishes synchronously and can retire this socket.
        if (!(beforeWrite ? beforeWrite() : promptConnectionReady(sessionId)) ||
            !stillOwnsInput() || unavailableCliRoute(sessionId) ||
            (protectedChoice && (!frame.runtimeRequestId ||
              confirmedAccountRequest(get().sessions[sessionId], protectedChoice) !== frame.runtimeRequestId))) {
          return reportSendFailure()
        }
      } catch {
        return reportSendFailure()
      }
      try {
        wsManager.send(sessionId, frame)
      } catch (error) {
        if (queued) return onUnknown ? onUnknown() : reportSendFailure()
        // The phone bridge may already have forwarded the prompt. Publish its
        // pending row before telling the composer to wait for confirmation.
        unconfirmed = { error }
      }
    }
    if ((writeBeforeCommit || runtime) && (!isCurrentPromptHost(sendOwner, workspace) ||
        (recovery && !isCurrentRewindHost(recovery[rewindHost])))) {
      if (unconfirmed) throw unconfirmed.error
      return
    }
    const hideDisplayContent = !isDirectAgentSession && options?.hideDisplayContent === true
    const userFacingContent =
      hideDisplayContent
        ? ''
        : options?.displayContent?.trim() || content.trim()
    const modelFacingContent = buildModelContent(content, attachments)
    const visibleAttachments = options?.displayAttachments ?? attachments
    const uiAttachments = mapQueuedDisplayAttachments(visibleAttachments)

    const taskStore = useCLITaskStore.getState()
    const sessionTasks = taskStore.sessionId === sessionId ? taskStore.tasks : []
    const allTasksDone = sessionTasks.length > 0 && sessionTasks.every((t) => t.status === 'completed')
    const completedTaskSummary = allTasksDone
      ? sessionTasks.map((t) => ({ id: t.id, subject: t.subject, status: t.status, activeForm: t.activeForm }))
      : []

    if (!isDirectAgentSession && allTasksDone) {
      void taskStore.resetCompletedTasks(sessionId)
    }

    if (!isDirectAgentSession) {
      updateOptimisticSessionTitle(sessionId, userFacingContent || content.trim())
    }

    // An explicit send returns to the live conversation; background events do not.
    historyPageControllers.get(sessionId)?.abort()
    historyPageControllers.delete(sessionId)
    const userMessageId = frame.nativeMessageUuid ?? frame.attachmentRequestId ?? frame.clientMessageId ?? nextId()
    if (firstSend) phoneInputIds.set(firstDraft, userMessageId)
    set((s) => {
      const session = s.sessions[sessionId] ?? createDefaultSessionState(sessionId)
      const bufferedDelta = consumePendingDelta(sessionId)
      const pendingAssistantText = `${session.streamingText}${bufferedDelta}`
      const now = Date.now()

      const newMessages = pendingAssistantText.trim()
        ? appendAssistantTextMessage(session.messages, pendingAssistantText, now, undefined, session.streamingMessageUuid)
        : [...session.messages]
      if (!isDirectAgentSession && allTasksDone) {
        newMessages.push({
          id: nextId(),
          type: 'task_summary',
          tasks: completedTaskSummary,
          timestamp: now,
        })
      }
      newMessages.push({
        id: userMessageId,
        type: 'user_text',
        ...(frame.selectedCommand && { selectedCommand: frame.selectedCommand }),
        ...(options?.sessionReferences?.length ? { sessionReferences: options.sessionReferences } : {}),
        ...(frame.expertise && { expertise: frame.expertise }),
        content: userFacingContent,
        ...(userFacingContent !== modelFacingContent ? { modelContent: modelFacingContent } : {}),
        attachments: isDirectAgentSession ? undefined : uiAttachments,
        timestamp: now,
        ...(isDirectAgentSession ? { pending: true } : { awaitingReplay: true }),
      })
      if (recovery || (options && 'preparedCliInput' in options)) submittedInputs.add(newMessages.at(-1)!)
      if (queued && frame.clientMessageId) {
        rememberCliRetry(newMessages.at(-1)!, session.queuedUserMessages?.find(item => item.id === queued.id))
      }

      if (!isDirectAgentSession && session.elapsedTimer) clearInterval(session.elapsedTimer)

      const timer = !isDirectAgentSession
        ? setInterval(() => {
            set((st) => ({ sessions: updateSessionIn(st.sessions, sessionId, (sess) => ({ elapsedSeconds: sess.elapsedSeconds + 1 })) }))
          }, 1000)
        : null

      return {
        sessions: {
          ...s.sessions,
          [sessionId]: {
            ...session,
            messages: newMessages,
            pendingQueuedMessageId: firstSend || (queued && !isDirectAgentSession) ? userMessageId : undefined,
            ...(queued && { queuedUserMessages: session.queuedUserMessages?.filter(row => row.id !== queued.id) }),
            ...(frame.clientMessageId && {
              pendingCliInputs: [...(session.pendingCliInputs ?? []), {
                ...recovery,
                id: userMessageId, content, attachments, createdAt: queued?.createdAt ?? now,
                ...(queued?.firstSend && { firstSend: true as const }),
                displayContent: userFacingContent, displayAttachments: options?.displayAttachments, hideDisplayContent,
                sessionReferences: options?.sessionReferences, composer: options?.composer, ultracode: options?.ultracode,
                ...(frame.selectedCommand && { selectedCommand: frame.selectedCommand }),
                ...(frame.expertise && { expertise: frame.expertise }),
              }],
            }),
            ...(frame.nativeMessageUuid && {
              nativeDelivery: {
                messageUuid: frame.nativeMessageUuid, state: 'pending' as const,
                draft: options?.nativeDraft ?? content,
              },
            }),
            deferRuntimeConfig: false,
            ...(session.nativeAgent?.state === 'available' && { nativeAgent: undefined }),
            ...(runtime && attachments?.length && {
              pendingRuntimeAttachment: {
                ...recovery,
                id: userMessageId, content, attachments, createdAt: queued?.createdAt ?? now, displayContent: userFacingContent,
                displayAttachments: visibleAttachments, sessionReferences: options?.sessionReferences, hideDisplayContent,
                composer: options?.composer,
              },
            }),
            scheduledTaskTurn: false,
            historyPageLoading: false,
            chatState: 'thinking',
            pendingBackgroundContinue: [],
            backgroundContinueNoticeId: undefined,
            isPreparingTurn: false,
            promptSuggestion: null,
            historyMutationEpoch: (session.historyMutationEpoch ?? 0) + 1,
            elapsedSeconds: 0,
            replaceHistoryOnCompletion: false,
            ...EMPTY_TEXT_STREAM,
            streamingResponseChars: 0,
            liveGeneration: isDirectAgentSession || isMemberSession ? undefined : { startedAt: Date.now(), initialChars: 0 },
            runtimeStartChars: 0,
            pendingRuntimeOutput: undefined,
            statusVerb: isDirectAgentSession ? '' : randomSpinnerVerb(),
            apiRetry: null,
            streamingFallback: null,
            elapsedTimer: timer,
            connectionState: isDirectAgentSession ? 'connected' : session.connectionState,
          },
        },
      }
    })

    if (unconfirmed) throw unconfirmed.error

    if (isMemberSession) {
      const owner = connectionSignal()
      void useTeamStore.getState().sendMessageToMember(sessionId, userFacingContent)
        .catch((err) => {
          if (owner.aborted) return
          const current = useTeamStore.getState().getMemberBySessionId(sessionId)
          const session = get().sessions[sessionId]
          if (!current || current.sessionId !== member.sessionId ||
              !session?.messages.some(message => message.id === userMessageId && message.type === 'user_text' && message.pending)) return

          const refusal = memberDeliveryRefusal(err)
          const message = refusal ?? t('teams.memberDeliveryUnknown')
          const messages = refusal ? session.messages.filter(item => item.id !== userMessageId) : session.messages
          const { isActive } = reconcileMemberReplies(sessionId, current, messages)
          set((s) => ({
            sessions: updateSessionIn(s.sessions, sessionId, () => ({
              chatState: isActive ? session.chatState : 'idle',
              ...(refusal && !session.composerDraft ? { composerDraft: { input: userFacingContent, attachments: [] } } : {}),
              messages: [
                ...messages,
                {
                  id: nextId(),
                  type: 'error',
                  message,
                  code: 'TEAM_MEMBER_MESSAGE_FAILED',
                  timestamp: Date.now(),
                },
              ],
            })),
          }))
          if (useTabStore.getState().activeTabId === sessionId) {
            useUIStore.getState().addToast({ type: 'error', message })
          }
        })
      return
    }

    if (
      isSubagentSession &&
      subagentTab?.sourceSessionId &&
      subagentTab.subagentToolUseId
    ) {
      void subagentsApi.sendMessage(
        subagentTab.sourceSessionId,
        subagentTab.subagentToolUseId,
        userFacingContent,
        subagentTab.subagentTaskId,
      ).catch((err) => {
        set((s) => ({
          sessions: updateSessionIn(s.sessions, sessionId, (session) => {
            const messages = [...session.messages]
            for (let index = messages.length - 1; index >= 0; index -= 1) {
              const message = messages[index]
              if (
                message?.type === 'user_text' &&
                message.pending === true &&
                message.content === userFacingContent
              ) {
                messages[index] = { ...message, pending: false }
                break
              }
            }
            messages.push({
              id: nextId(),
              type: 'error',
              message: err instanceof Error ? err.message : String(err),
              code: 'SUBAGENT_MESSAGE_FAILED',
              timestamp: Date.now(),
            })
            return { chatState: 'idle', messages }
          }),
        }))
      })
      return
    }

    if (frame.nativeMessageUuid) {
      scheduleDeliveryCheck(sessionId, frame.nativeMessageUuid, 5000)
      return
    }
    if (runtime || writeBeforeCommit) return
    if (cli && !stillOwnsInput()) return false
    if (configure) sendCliRuntimeConfig(sessionId, selection)
    if (cli && !stillOwnsInput()) return false
    if (origin && !isCurrentRewindHost(origin.host)) return false
    wsManager.send(sessionId, frame)
  },

  respondToPermission: (sessionId, requestId, allowed, options) => {
    const session = get().sessions[sessionId]
    const pending = getPendingPermission(session, requestId)
    if (!pending || pending.requestId !== requestId || pending.submitting || pending.sourceConflict) return false
    const offer = getRuntimeApproval(session, requestId)
    if (isRuntimePermission(pending) && !acceptsRuntimeDecision(pending, offer, allowed, options)) return false
    const attachmentAttemptId = pending.attachmentAttemptId !== undefined && options?.attachments?.length
      ? newInputAttemptId() : undefined
    const inputAttemptId = session?.inputAttemptIds ? attachmentAttemptId ?? newInputAttemptId() : undefined
    const response = {
      type: 'permission_response' as const,
      requestId,
      ...(pending.requestInstanceId && { requestInstanceId: pending.requestInstanceId }),
      ...(inputAttemptId && { inputAttemptId }),
      allowed,
      ...(options?.rule ? { rule: options.rule } : {}),
      ...(options?.updatedInput ? { updatedInput: options.updatedInput } : {}),
      ...(options?.denyMessage ? { denyMessage: options.denyMessage } : {}),
      ...(options?.attachments?.length ? { attachments: options.attachments } : {}),
      ...(attachmentAttemptId && { attachmentAttemptId }),
      ...(options?.permissionUpdates?.length ? { permissionUpdates: options.permissionUpdates } : {}),
      ...(options?.runtimeOverride ? { runtimeOverride: runtimeMessageFields(options.runtimeOverride) } : {}),
    }
    // The native bridge validates the inner JSON, including the approval envelope
    // and attempt id. Once posted, a close alone cannot prove non-delivery.
    const phone = getPhoneWorkspace()
    if (phone) {
      const bytes = PHONE_MESSAGE_LIMIT_BYTES[phone.remote ? 'remote' : 'lan']
      if (new TextEncoder().encode(JSON.stringify(response)).byteLength >= bytes) {
        useUIStore.getState().addToast({ type: 'error', message: t('chat.messageTooLarge', { limit: bytes / (1024 * 1024) }) })
        return false
      }
    }
    const replacePending = (expected: PendingPermission, next: PendingPermission) => set((s) => ({
      sessions: updateSessionIn(s.sessions, sessionId, (session) => {
        const pendingPermissions = getPendingPermissionRecord(session)
        if (pendingPermissions[requestId] !== expected) return {}
        pendingPermissions[requestId] = next
        return {
          pendingPermissions,
          pendingPermission: session.pendingPermission?.requestId === requestId ? next : session.pendingPermission,
        }
      }),
    }))
    // The transport can synchronously refresh this prompt, resolve it or
    // replace its owner. Only the same prompt inherits the in-flight lock.
    const submitting = {
      ...pending, submitting: true, inputAttemptId, runtimeEcho: undefined, approvalError: undefined,
      ...(attachmentAttemptId && { attachmentAttemptId }),
    }
    replacePending(pending, submitting)
    if (getPendingPermission(get().sessions[sessionId], requestId) !== submitting) return false
    const sent = requestId.startsWith('runtime:')
      ? approvalConnectionReady(get().sessions[sessionId]) && sendRuntimeFrame(sessionId, response, undefined, () => {
          const current = get().sessions[sessionId]
          return approvalConnectionReady(current) && getPendingPermission(current, requestId) === submitting &&
            getRuntimeApproval(current, requestId) === offer
        })
      : sendApproval(sessionId, response)
    if (getPendingPermission(get().sessions[sessionId], requestId) !== submitting) return sent
    if (!sent) {
      replacePending(submitting, { ...pending, submitting: false, runtimeEcho: undefined, approvalError: 'permission.notSent' })
    } else if (options?.runtimeOverride) {
      const runtime = useSessionRuntimeStore.getState()
      const previous = runtime.selections[sessionId]
      runtime.setSelection(sessionId, options.runtimeOverride)
      const selection = useSessionRuntimeStore.getState().selections[sessionId]
      if (selection) replacePending(submitting, { ...submitting, runtimeEcho: { previous, selection } })
    }
    return sent
  },

  recordAskUserQuestionActivity: (sessionId, requestId) => {
    const session = get().sessions[sessionId]
    const pending = getActionablePermission(session, requestId)
    if (pending?.toolName !== 'AskUserQuestion') return false
    if (!permissionChoices(pending, getRuntimeApproval(session, requestId)).question) return false
    return sendApproval(sessionId, {
      type: 'ask_user_question_activity', requestId,
      ...(pending.requestInstanceId && { requestInstanceId: pending.requestInstanceId }),
    })
  },

  respondToComputerUsePermission: (sessionId, requestId, response) => {
    const session = get().sessions[sessionId]
    if (!session) return
    const pending = getPendingComputerUsePermissionRecord(session)[requestId]
    if (!pending || pending.submitting) return
    const inputAttemptId = session.inputAttemptIds ? newInputAttemptId() : undefined
    const replacePending = (expected: PendingComputerUsePermission, next: PendingComputerUsePermission) => set((s) => ({
      sessions: updateSessionIn(s.sessions, sessionId, (session) => {
        const pendingComputerUsePermissions = getPendingComputerUsePermissionRecord(session)
        if (pendingComputerUsePermissions[requestId] !== expected) return {}
        pendingComputerUsePermissions[requestId] = next
        return {
          pendingComputerUsePermissions,
          pendingComputerUsePermission: getCurrentComputerUsePermission(
            pendingComputerUsePermissions,
            session.pendingComputerUsePermission,
          ),
        }
      }),
    }))
    const submitting = { ...pending, submitting: true, inputAttemptId, approvalError: undefined }
    replacePending(pending, submitting)
    if (get().sessions[sessionId]?.pendingComputerUsePermissions?.[requestId] !== submitting) return
    const sent = sendApproval(sessionId, {
      type: 'computer_use_permission_response',
      requestId,
      ...(inputAttemptId && { inputAttemptId }),
      response,
    })
    if (!sent) replacePending(submitting, { ...pending, submitting: false, approvalError: 'permission.notSent' })
  },

  setSessionRuntime: (sessionId, selection) => {
    const session = get().sessions[sessionId]
    if (session?.nativeAgent) return
    const engine = session?.antigravity?.state
    if (engine === 'active' || engine === 'pending' || engine === 'resume') return
    if (unavailableCliRoute(sessionId, selection)) return
    if (session?.awaitingRuntime && !needsRuntimeReceipt(sessionId, selection)) {
      set(state => ({ sessions: updateSessionIn(state.sessions, sessionId, () => EMPTY_RUNTIME_CONFIRMATION) }))
    }
    if (session?.deferRuntimeConfig && !session.messages.length && !session.awaitingRuntime) return
    sendCliRuntimeConfig(sessionId, selection)
  },

  openNativeAgent: (sessionId) => {
    const current = get().sessions[sessionId]
    const native = current?.nativeAgent
    if (!current || !native || !isDesktopRuntime() || isSideChatSession(sessionId) ||
        (native.state !== 'available' && native.state !== 'resume' && native.state !== 'failed') ||
        current.connectionState !== 'connected' || !wsManager.isConnected(sessionId) || current.awaitingReconnectSync ||
        current.chatState !== 'idle' || current.isPreparingTurn || current.queuedUserMessages?.length ||
        (current.antigravity && current.antigravity.state !== 'available') ||
        useSessionCliRuntimeStore.getState().statusBySessionId[sessionId] === 'pending') return
    const resume = native.state === 'resume' || native.resume
    const repository = resume ? undefined : repositoryLaunchOptions(current.repositoryLaunchDraft)
    const providers = useProviderStore.getState()
    const settings = useSettingsStore.getState()
    const selection = resume ? undefined : nativeAgentSelection(
      useSessionRuntimeStore.getState().selections[sessionId], providers.providers, providers.activeId,
      settings.activeProviderName, settings.currentModel?.id,
    )
    if (!resume) {
      const session = useSessionStore.getState().sessions.find(row => row.id === sessionId)
      if (!selection || current.messages.length || current.streamingText || (session?.messageCount ?? 0) > 0 ||
          !isNativeLaunchProjectReady(current, session) || (!native.repositoryLaunch && repository)) return
    }

    set(state => ({ sessions: updateSessionIn(state.sessions, sessionId, () => ({
      nativeAgent: { ...native, ...selection, state: 'pending', reason: undefined, resume },
    })) }))
    try {
      wsManager.send(sessionId, { type: 'open_native_agent', ...selection, ...(repository && { repository }) })
    } catch {
      get().handleServerMessage(sessionId, { type: 'native_agent_session', state: 'failed', reason: 'unavailable' })
    }
  },

  openAntigravity: (sessionId, modelId) => {
    const current = get().sessions[sessionId]
    if (usesNativeAgent(current) || current?.isSwitchingProject || current?.isPreparingTurn) return
    const draft = current?.antigravity?.state === 'resume' ? null : current?.repositoryLaunchDraft
    if (!current?.antigravity || current.antigravity.state === 'pending' || current.antigravity.state === 'active' ||
        (!current.antigravity.repositoryLaunch && hasRepositoryLaunchChoice(draft)) ||
        useSessionCliRuntimeStore.getState().statusBySessionId[sessionId] === 'pending' ||
        current.connectionState !== 'connected' || current.chatState !== 'idle' || !wsManager.isConnected(sessionId)) return
    const repository = repositoryLaunchOptions(draft)
    set(state => ({ sessions: updateSessionIn(state.sessions, sessionId, session => ({
      ...session, antigravity: { state: 'pending', modelId },
    })) }))
    try {
      wsManager.send(sessionId, { type: 'open_antigravity', modelId, ...(repository ? { repository } : {}) })
    } catch {
      get().handleServerMessage(sessionId, { type: 'antigravity_session', state: 'failed', modelId, repositoryLaunch: current.antigravity.repositoryLaunch })
    }
  },

  setAntigravityConfig: (sessionId, key, value) => {
    const session = get().sessions[sessionId]
    const engine = session?.antigravity
    const config = session?.runtimeSnapshot?.configuration
    if (!session || engine?.state !== 'active' || !engine.canConfigure || engine.configStatus === 'pending' ||
        session.connectionState !== 'connected' || !wsManager.isConnected(sessionId) ||
        !config?.[key]?.options.some(option => option.value === value)) return
    set(s => ({ sessions: updateSessionIn(s.sessions, sessionId, () => ({
      antigravity: { ...engine, configStatus: 'pending' as const },
    })) }))
    try {
      wsManager.send(sessionId, { type: 'set_antigravity_config', key, value, revision: config.revision })
    } catch {
      set(s => ({ sessions: updateSessionIn(s.sessions, sessionId, () => ({
        antigravity: { ...engine, configStatus: 'failed' as const },
      })) }))
      useUIStore.getState().addToast({ type: 'error', message: t('settings.runtime.changeFailed') })
    }
  },

  setSessionCliRuntime: (sessionId, runtimeId) => {
    const runtime = useSessionCliRuntimeStore.getState()
    if (
      usesNativeAgent(get().sessions[sessionId]) ||
      get().sessions[sessionId]?.connectionState !== 'connected' ||
      !wsManager.isConnected(sessionId) ||
      runtime.statusBySessionId[sessionId] === 'pending'
    ) return

    runtime.request(sessionId, runtimeId)
    try {
      wsManager.send(sessionId, { type: 'set_cli_runtime', cliRuntimeId: runtimeId })
    } catch {
      runtime.fail(sessionId)
    }
  },

  setSessionPermissionMode: (sessionId, mode) => {
    // Allowed mid-turn: the server applies it to the running CLI, so tool calls
    // after the switch use the new mode without interrupting the turn.
    if (!get().sessions[sessionId] || usesNativeAgent(get().sessions[sessionId])) return
    wsManager.send(sessionId, { type: 'set_permission_mode', mode })
  },

  stopGeneration: (sessionId, options) => {
    const session = get().sessions[sessionId]
    if (session?.pendingStop) return false
    const turnId = session?.stopTurnId ?? null
    const team = options?.team ?? teamStopTarget(useTeamPlanStore.getState().bySession[sessionId]?.plan)
    if (options?.turnId !== undefined && (options.turnId !== turnId || (!options.team && team))) {
      if (options.notifyOnFailure !== false) useUIStore.getState().addToast({ type: 'error', message: t('chat.stopTargetChanged') })
      return false
    }
    if (usesNativeAgent(session)) {
      if (team || !isDesktopRuntime() || session?.nativeAgent?.state !== 'active' || session.nativeStopPending ||
          session.chatState === 'idle' || !wsManager.isConnected(sessionId)) return false
      if (!sendStop(sessionId, { type: 'stop_generation' }, options?.notifyOnFailure)) return false
      set(state => ({ sessions: updateSessionIn(state.sessions, sessionId, () => ({ nativeStopPending: true })) }))
      return true
    }
    if (team || turnId) {
      const target = { sessionId, turnId, team, ...(options?.forRewind && { forRewind: true }) }
      if (!sendStop(sessionId, { type: 'stop_generation', target }, options?.notifyOnFailure)) return false
      // Closing and rewinding depend on acceptance. A sent frame alone is insufficient.
      let finish!: (error?: string) => void
      const result = new Promise<string | undefined>(resolve => { finish = resolve })
      const pendingStop = {
        ...target, result, finish, notifyOnFailure: options?.notifyOnFailure ?? true,
        approvals: new Set(session ? stopApprovals(session) : []),
        historyMutationEpoch: historyReadEpoch(session),
      }
      set(state => ({ sessions: updateSessionIn(state.sessions, sessionId, () => ({ pendingStop })) }))
      return true
    }
    if (!sendStop(sessionId, { type: 'stop_generation' }, options?.notifyOnFailure)) return false
    applyGenerationStop(sessionId)
    return true
  },

  stopBackgroundTask: (sessionId, taskId) => {
    const session = get().sessions[sessionId]
    const task = session?.backgroundAgentTasks?.[taskId]
    if (session?.pendingStop || !task || task.status !== 'running' || session?.stoppingBackgroundTaskIds?.[taskId]) return true
    if (!sendStop(sessionId, { type: 'stop_background_task', taskId })) return false

    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, (current) => ({
        stoppingBackgroundTaskIds: {
          ...current.stoppingBackgroundTaskIds,
          [taskId]: true,
        },
      })),
    }))
    return true
  },

  invalidatePhoneSession: async (sessionId, state) => {
    const workspace = getPhoneWorkspace()
    if (!workspace?.connected) return
    const owner = connectionSignal()
    const lifecycle = get().sessions[sessionId] ? advanceHistoryLifecycle(sessionId) : currentHistoryLifecycle(sessionId)
    const isCurrent = () => workspace.connected && isCurrentPromptHost(owner, workspace) &&
      isCurrentHistoryLifecycle(sessionId, lifecycle)
    // Aborting an older read can synchronously retire its connection.
    if (!isCurrent()) return
    const session = get().sessions[sessionId]
    const queue = session ? session.queuedUserMessages : workspace.getQueue(sessionId)
    // Receipt tracking uses the exact submitted object. Only ordinary waiting
    // rows can auto-send on completion and need a new, paused snapshot.
    const canAutoSend = (row: QueuedUserMessage) => !row.paused && !row.delivery && !row.recoveredFromRewind
    const paused = queue?.some(canAutoSend)
      ? queue.map(row => canAutoSend(row) ? { ...row, paused: true } : row)
      : queue
    if (!session) {
      if (paused && paused !== queue) workspace.saveQueue(sessionId, paused)
      return
    }

    const pending = state === 'pending'
    set(current => ({
      sessions: updateSessionIn(current.sessions, sessionId, chat => ({
        phoneMutationPending: pending,
        queuedUserMessages: paused,
        historyStatus: 'loading',
        historyError: null,
        historyPageLoading: false,
        historyRecoveryStatus: undefined,
        historyPage: undefined,
        historyWindowed: false,
        promptSuggestion: null,
        // Cold hydration merges live arrivals. Drop the old transcript first
        // so a removed turn cannot survive a partial read or a failed retry.
        ...(!pending && {
          historyHydrated: false,
          messages: chat.messages.filter(row =>
            row.type === 'user_text' && (row.pending || row.optimisticQueued || row.awaitingReplay)),
        }),
      })),
    }))
    if (pending || !isCurrent()) return
    await get().loadHistory(sessionId)
    const loaded = get().sessions[sessionId]
    if (isCurrent() && loaded?.historyStatus === 'ready' && !loaded.historyWindowed && !loaded.messages.length) {
      useSessionStore.getState().updateSessionMessageCount(sessionId, 0)
    }
  },

  loadHistory: async (sessionId, options) => {
    if (get().sessions[sessionId]?.phoneMutationPending) return
    if (isSideChatSession(sessionId)) {
      set((state) => ({ sessions: updateSessionIn(state.sessions, sessionId, () => ({ historyStatus: 'ready', historyHydrated: true })) }))
      return
    }
    if (historyPageControllers.has(sessionId)) {
      historyPageControllers.get(sessionId)?.abort()
      historyPageControllers.delete(sessionId)
      set((state) => ({ sessions: updateSessionIn(state.sessions, sessionId, () => ({ historyPageLoading: false })) }))
    }
    const lifecycleGeneration = currentHistoryLifecycle(sessionId)
    const workspace = getPhoneWorkspace()
    const isCurrentRead = () => isCurrentHistoryLifecycle(sessionId, lifecycleGeneration) && workspace === getPhoneWorkspace()
    const existingLoad = historyLoadsInFlight.get(sessionId)
    if (existingLoad?.lifecycleGeneration === lifecycleGeneration) {
      return existingLoad.promise
    }
    if (existingLoad) {
      existingLoad.controller.abort()
      historyLoadsInFlight.delete(sessionId)
    }
    const controller = new AbortController()
    historyRecoveryControllers.get(sessionId)?.abort()
    historyRecoveryControllers.delete(sessionId)

    // Workflow runs are rebuilt from disk alongside the transcript. Without
    // this, reopening a session that ran a workflow showed no trace of it —
    // the progress stream that populates the panel is live-only.
    void useWorkflowStore.getState().hydrateSession(sessionId).then(() => {
      if (!isCurrentRead()) return
      const session = get().sessions[sessionId]
      const activity = session && pruneWorkflowActivity(sessionId, session)
      if (activity) set(state => ({ sessions: updateSessionIn(state.sessions, sessionId, () => activity) }))
    })

    const sessionAtLoadStart = get().sessions[sessionId]
    const taskStoreAtLoadStart = useCLITaskStore.getState()
    let terminalReconnectBoundary = terminalReconnectHistoryBoundaries.get(sessionId)
    if (
      terminalReconnectBoundary?.lifecycleGeneration !== lifecycleGeneration
    ) {
      terminalReconnectHistoryBoundaries.delete(sessionId)
      terminalReconnectBoundary = undefined
    }
    if (options?.mode === 'terminal-reconnect') {
      terminalReconnectBoundary = ensureTerminalReconnectHistoryBoundary(
        sessionId,
        sessionAtLoadStart,
        { activated: true },
      )
    }
    // A dormant reconnect boundary still supplies pre-reconnect revision and
    // reference guards. Only an idle/terminal snapshot authorizes discarding
    // its cached message ids.
    const discardBaselineMessages = terminalReconnectBoundary?.activated === true
    const shouldBackfillColdHistory = discardBaselineMessages ||
      sessionAtLoadStart?.historyHydrated !== true
    const reconcileReconnectBackgroundActivity = Boolean(
      terminalReconnectBoundary && shouldBackfillColdHistory,
    )
    const useLatestReconnectBaselines = Boolean(
      terminalReconnectBoundary &&
      (
        options?.mode === 'terminal-reconnect' ||
        (terminalReconnectBoundary.activated && sessionAtLoadStart?.chatState === 'idle')
      ),
    )
    const discardedBaselineMessagesById = useLatestReconnectBaselines &&
      terminalReconnectBoundary
      ? terminalReconnectBoundary.latestTerminalBaselineMessagesById
      : terminalReconnectBoundary?.baselineMessagesById
    const requestedMutationEpoch = historyReadEpoch(sessionAtLoadStart)
    const requestedMessages = sessionAtLoadStart?.messages
    const requestedTokenUsage = terminalReconnectBoundary
      ? useLatestReconnectBaselines
        ? terminalReconnectBoundary.latestReconnectTokenUsage
        : terminalReconnectBoundary.requestedTokenUsage
      : sessionAtLoadStart?.tokenUsage
    const requestedActiveGoalRevision = terminalReconnectBoundary
      ? useLatestReconnectBaselines
        ? terminalReconnectBoundary.latestReconnectActiveGoalRevision
        : terminalReconnectBoundary.requestedActiveGoalRevision
      : sessionAtLoadStart?.activeGoalRevision ?? 0
    const requestedTaskStoreSessionId = terminalReconnectBoundary
      ? useLatestReconnectBaselines
        ? terminalReconnectBoundary.latestReconnectTaskStoreSessionId
        : terminalReconnectBoundary.requestedTaskStoreSessionId
      : taskStoreAtLoadStart.sessionId
    const requestedTasks = terminalReconnectBoundary
      ? useLatestReconnectBaselines
        ? terminalReconnectBoundary.latestReconnectTasks
        : terminalReconnectBoundary.requestedTasks
      : taskStoreAtLoadStart.tasks
    const requestedReloadCompletionGeneration = terminalReconnectBoundary
      ? useLatestReconnectBaselines
        ? terminalReconnectBoundary.latestReconnectReloadCompletionGeneration
        : terminalReconnectBoundary.requestedReloadCompletionGeneration
      : historyReloadCompletionGenerations.get(sessionId) ?? 0
    let load!: Promise<void>
    load = (async () => {
      try {
        set((state) => {
          if (!isCurrentRead()) return state
          const session = state.sessions[sessionId]
          if (!session) return state
          return {
            sessions: updateSessionIn(state.sessions, sessionId, () => ({
              historyStatus: 'loading',
              historyError: null,
            })),
          }
        })
        const {
          uiMessages,
          page,
          historyComplete,
          activeGoal,
          hasRestoredGoalState,
          restoredNotifications,
          restoredBackgroundTasks,
          lastTodos,
          hasMessagesAfterTaskCompletion,
          tokenUsage,
        } = await fetchAndMapSessionHistory(
          sessionId,
          sessionOwnedActivityToolUseIds(get().sessions[sessionId]),
          controller.signal,
        )
        let historyApplied = false
        set((state) => {
          if (!isCurrentRead()) return state
          const session = state.sessions[sessionId]
          if (!session) return state
          const currentPreHydrationBoundary =
            terminalReconnectHistoryBoundaries.get(sessionId)
          const activityReconnectBoundary = terminalReconnectBoundary ?? (
            currentPreHydrationBoundary?.preHydrationGap === true &&
            currentPreHydrationBoundary.lifecycleGeneration === lifecycleGeneration
              ? currentPreHydrationBoundary
              : undefined
          )
          // The first cold request can predate the socket gap that it overlaps.
          // Re-read that dormant boundary at apply time so background task and
          // notification mutations received after the gap still overlay its
          // stale REST snapshot (including explicit notification deletion).
          const reconcileBackgroundActivityAtApply =
            reconcileReconnectBackgroundActivity || Boolean(
              activityReconnectBoundary && shouldBackfillColdHistory,
            )
          const reloadCompletionGenerationChanged =
            (historyReloadCompletionGenerations.get(sessionId) ?? 0) !==
              requestedReloadCompletionGeneration
          if (
            !shouldBackfillColdHistory &&
            historyReadEpoch(session) !== requestedMutationEpoch
          ) {
            const abortedLoadUpdate = buildAbortedHistoryLoadUpdate(session)
            return Object.keys(abortedLoadUpdate).length > 0
              ? {
                  sessions: updateSessionIn(
                    state.sessions,
                    sessionId,
                    () => abortedLoadUpdate,
                  ),
                }
              : state
          }
          if (reloadCompletionGenerationChanged) {
            return state
          }
          const tokenUsageChangedWhileLoading = shouldBackfillColdHistory &&
            session.tokenUsage !== requestedTokenUsage
          const restoredTokenUsage = discardBaselineMessages && tokenUsage === null
            ? { input_tokens: 0, output_tokens: 0 }
            : tokenUsage
          const cliInputs = cliInputsAfterHistory(session, uiMessages)
          durableHistoryRows.set(sessionId, new WeakSet(uiMessages))
          historyApplied = true
          if (session.messages.length > 0) {
            return { sessions: updateSessionIn(state.sessions, sessionId, (s) => {
              const currentBackgroundAgentTasks = reconcileBackgroundActivityAtApply &&
                activityReconnectBoundary
                ? liveBackgroundTasksAfterBoundary(
                    s.backgroundAgentTasks ?? {},
                    activityReconnectBoundary,
                  )
                : s.backgroundAgentTasks ?? {}
              const currentAgentTaskNotifications =
                reconcileBackgroundActivityAtApply && activityReconnectBoundary
                  ? liveAgentTaskNotificationsAfterBoundary(
                      s.agentTaskNotifications,
                      activityReconnectBoundary,
                    )
                  : s.agentTaskNotifications
              const applicableRestoredNotifications =
                reconcileBackgroundActivityAtApply && activityReconnectBoundary
                  ? restoredAgentTaskNotificationsAfterBoundary(
                      restoredNotifications,
                      s.agentTaskNotifications,
                      currentBackgroundAgentTasks,
                      activityReconnectBoundary,
                    )
                  : restoredNotifications
              const backgroundAgentTasks = reconcileBackgroundActivityAtApply &&
                activityReconnectBoundary
                ? mergeBackgroundAgentTaskRecords(
                    applyReconnectActiveTaskSnapshot(
                      restoredBackgroundTasks,
                      activityReconnectBoundary.snapshotActiveBackgroundTaskIds,
                    ),
                    currentBackgroundAgentTasks,
                  )
                : mergeBackgroundAgentTaskRecords(
                    currentBackgroundAgentTasks,
                    restoredBackgroundTasks,
                  )
              const currentLiveMessages = discardBaselineMessages
                ? s.messages.filter((message) =>
                    memoryReceiptSources.get(message) === 'live' ||
                    discardedBaselineMessagesById?.get(message.id) !== message)
                : terminalReconnectBoundary
                  ? s.messages.filter((message) =>
                      terminalReconnectBoundary
                        .preHydrationRestoredMessagesById.get(message.id) !== message &&
                      (
                        !hasRestoredGoalState ||
                        message.type !== 'goal_event' ||
                        discardedBaselineMessagesById?.get(message.id) !== message
                      ))
                : s.messages
              const liveMessages = !discardBaselineMessages &&
                shouldBackfillColdHistory &&
                s.chatState === 'idle' &&
                unchangedExceptForMemoryReceipts(s.messages, requestedMessages)
                ? dropDuplicateTranscriptTextMessages(
                    mergeRestoredTranscriptMessageIds(s.messages, uiMessages, s.pendingCliInputs),
                  )
                : currentLiveMessages
              const messages = shouldBackfillColdHistory
                ? mergeBackgroundTaskMessages(
                    mergeColdRestoredHistoryIntoLiveMessages(
                      uiMessages,
                      liveMessages,
                      terminalReconnectBoundary?.preHydrationRestoredMessagesById,
                    ),
                    backgroundAgentTasks,
                  )
                : mergeRestoredHistoryIntoLiveMessages(
                    mergeBackgroundTaskMessages(
                      mergeRestoredMemoryReceipts(s.messages, uiMessages),
                      backgroundAgentTasks,
                    ),
                    uiMessages,
                    s.pendingCliInputs,
                  )
              const agentTaskNotifications = mergeAgentTaskNotificationRecords(
                currentAgentTaskNotifications,
                applicableRestoredNotifications,
                backgroundAgentTasks,
              )
              const nextTokenUsage = tokenUsageChangedWhileLoading
                ? s.tokenUsage
                : restoredTokenUsage ?? s.tokenUsage
              rebasePreHydrationBoundaryAfterHistoryApply(
                sessionId,
                s,
                {
                  messages,
                  tokenUsage: nextTokenUsage,
                  backgroundAgentTasks,
                  agentTaskNotifications,
                },
              )
              return {
                historyStatus: 'ready',
                ...(s.rewindHistoryRetry && historyComplete && !containsRewoundPrompt(messages, s.rewindHistoryRetry.messageId) &&
                  { rewindHistoryRetry: undefined }),
                historyPage: page,
                ...cliInputs,
                historyWindowed: !historyComplete,
                historyRecoveryStatus: historyComplete ? 'ready' : 'loading',
                historyHydrated: true,
                historyError: null,
                ...(shouldBackfillColdHistory ? {
                  streamAttemptStartIndex: rebaseStreamAttemptStartIndex(
                    s.messages,
                    messages,
                    s.streamAttemptStartIndex,
                  ),
                } : {}),
                activeGoal: activeGoalAfterHistoryLoad(
                  s,
                  requestedActiveGoalRevision,
                  activeGoal,
                  hasRestoredGoalState || (discardBaselineMessages && historyComplete),
                ),
                agentTaskNotifications,
                backgroundAgentTasks,
                tokenUsage: nextTokenUsage,
                ...reconcilePendingBackgroundTaskStopFailures(
                  s,
                  backgroundAgentTasks,
                  messages,
                ),
              }
            }) }
          }
          return { sessions: updateSessionIn(state.sessions, sessionId, (s) => {
            const currentBackgroundAgentTasks = reconcileBackgroundActivityAtApply &&
              activityReconnectBoundary
              ? liveBackgroundTasksAfterBoundary(
                  s.backgroundAgentTasks ?? {},
                  activityReconnectBoundary,
                )
              : s.backgroundAgentTasks ?? {}
            const currentAgentTaskNotifications =
              reconcileBackgroundActivityAtApply && activityReconnectBoundary
                ? liveAgentTaskNotificationsAfterBoundary(
                    s.agentTaskNotifications,
                    activityReconnectBoundary,
                  )
                : s.agentTaskNotifications
            const applicableRestoredNotifications =
              reconcileBackgroundActivityAtApply && activityReconnectBoundary
                ? restoredAgentTaskNotificationsAfterBoundary(
                    restoredNotifications,
                    s.agentTaskNotifications,
                    currentBackgroundAgentTasks,
                    activityReconnectBoundary,
                  )
                : restoredNotifications
            const backgroundAgentTasks = reconcileBackgroundActivityAtApply &&
              activityReconnectBoundary
              ? mergeBackgroundAgentTaskRecords(
                  applyReconnectActiveTaskSnapshot(
                    restoredBackgroundTasks,
                    activityReconnectBoundary.snapshotActiveBackgroundTaskIds,
                  ),
                  currentBackgroundAgentTasks,
                )
              : mergeBackgroundAgentTaskRecords(
                  currentBackgroundAgentTasks,
                  restoredBackgroundTasks,
                )
            const messages = mergeBackgroundTaskMessages(uiMessages, backgroundAgentTasks)
            const agentTaskNotifications = mergeAgentTaskNotificationRecords(
              currentAgentTaskNotifications,
              applicableRestoredNotifications,
              backgroundAgentTasks,
            )
            const nextTokenUsage = tokenUsageChangedWhileLoading
              ? s.tokenUsage
              : restoredTokenUsage ?? s.tokenUsage
            rebasePreHydrationBoundaryAfterHistoryApply(
              sessionId,
              s,
              {
                messages,
                tokenUsage: nextTokenUsage,
                backgroundAgentTasks,
                agentTaskNotifications,
              },
            )
            return {
              historyStatus: 'ready',
              ...(s.rewindHistoryRetry && historyComplete && !containsRewoundPrompt(messages, s.rewindHistoryRetry.messageId) &&
                { rewindHistoryRetry: undefined }),
              historyPage: page,
              ...cliInputs,
              historyWindowed: !historyComplete,
              historyRecoveryStatus: historyComplete ? 'ready' : 'loading',
              historyHydrated: true,
              historyError: null,
              ...(shouldBackfillColdHistory ? {
                streamAttemptStartIndex: rebaseStreamAttemptStartIndex(
                  s.messages,
                  messages,
                  s.streamAttemptStartIndex,
                ),
              } : {}),
              activeGoal: activeGoalAfterHistoryLoad(
                s,
                requestedActiveGoalRevision,
                activeGoal,
                hasRestoredGoalState || (discardBaselineMessages && historyComplete),
              ),
              agentTaskNotifications,
              backgroundAgentTasks,
              tokenUsage: nextTokenUsage,
              ...reconcilePendingBackgroundTaskStopFailures(
                s,
                backgroundAgentTasks,
                messages,
              ),
            }
          }) }
        })
        if (!historyApplied || controller.signal.aborted) return
        if (!historyComplete && page) void recoverSessionHistory(sessionId, page.sourceVersion, requestedActiveGoalRevision)
        if (
          terminalReconnectBoundary &&
          !terminalReconnectBoundary.preHydrationGap &&
          terminalReconnectHistoryBoundaries.get(sessionId) === terminalReconnectBoundary
        ) {
          terminalReconnectHistoryBoundaries.delete(sessionId)
        }
        const currentTaskStore = useCLITaskStore.getState()
        const taskStoreChangedWhileLoading =
          currentTaskStore.sessionId !== requestedTaskStoreSessionId ||
          currentTaskStore.tasks !== requestedTasks
        if (historyComplete && !taskStoreChangedWhileLoading) {
          if (lastTodos && lastTodos.length > 0) {
            if (
              currentTaskStore.sessionId === sessionId &&
              (
                discardBaselineMessages ||
                terminalReconnectBoundary !== undefined ||
                currentTaskStore.tasks.length === 0
              )
            ) {
              currentTaskStore.setTasksFromTodos(lastTodos, sessionId)
            }
          } else {
            currentTaskStore.setTasksFromTodos([], sessionId)
          }
          if (hasMessagesAfterTaskCompletion) {
            currentTaskStore.markCompletedAndDismissed(sessionId)
          }
          rebasePreHydrationBoundaryAfterTaskHistoryApply(
            sessionId,
            requestedTaskStoreSessionId,
            requestedTasks,
          )
        }
      } catch (error) {
        // Session may not have messages yet
        set((state) => {
          if (!isCurrentRead()) return state
          const session = state.sessions[sessionId]
          if (!session) return state
          const reloadCompletionGenerationChanged =
            (historyReloadCompletionGenerations.get(sessionId) ?? 0) !==
              requestedReloadCompletionGeneration
          if (
            !shouldBackfillColdHistory &&
            historyReadEpoch(session) !== requestedMutationEpoch
          ) {
            const abortedLoadUpdate = buildAbortedHistoryLoadUpdate(session)
            return Object.keys(abortedLoadUpdate).length > 0
              ? {
                  sessions: updateSessionIn(
                    state.sessions,
                    sessionId,
                    () => abortedLoadUpdate,
                  ),
                }
              : state
          }
          if (reloadCompletionGenerationChanged) {
            return state
          }
          const pendingFailureUpdate = reconcilePendingBackgroundTaskStopFailures(
            session,
            session.backgroundAgentTasks ?? {},
            session.messages,
          )
          return {
            sessions: updateSessionIn(state.sessions, sessionId, () => ({
              historyStatus: 'error',
              historyError: describeHistoryLoadError(error),
              ...pendingFailureUpdate,
            })),
          }
        })
      } finally {
        const currentLoad = historyLoadsInFlight.get(sessionId)
        if (
          currentLoad?.promise === load &&
          currentLoad.lifecycleGeneration === lifecycleGeneration
        ) {
          historyLoadsInFlight.delete(sessionId)
        }
      }
    })()

    historyLoadsInFlight.set(sessionId, { lifecycleGeneration, promise: load, controller })
    return load
  },

  loadOlderHistory: async (sessionId) => {
    if (isSideChatSession(sessionId)) return
    const teams = useTeamStore.getState()
    if (teams.getMemberBySessionId(sessionId)) return teams.loadOlderMemberHistory(sessionId)
    await loadOlderHistoryPage(sessionId, get, set)
  },

  reloadHistory: async (sessionId, guard, options) => {
    const owner = connectionSignal()
    const retry = get().sessions[sessionId]?.rewindHistoryRetry
    const recovery = retry ?? (guard?.rewindConfirmed && guard.rewoundMessageId
      ? { messageId: guard.rewoundMessageId, host: captureRewindHost() }
      : undefined)
    const requireApplied = options?.requireApplied || !!recovery
    const skipReload = () => {
      if (requireApplied) throw new Error('History reload was not applied')
    }
    if (isSideChatSession(sessionId) || get().sessions[sessionId]?.phoneMutationPending) return skipReload()
    if (historyPageControllers.has(sessionId)) {
      historyPageControllers.get(sessionId)?.abort()
      historyPageControllers.delete(sessionId)
      set((state) => ({ sessions: updateSessionIn(state.sessions, sessionId, () => ({ historyPageLoading: false })) }))
    }
    const lifecycleGeneration = currentHistoryLifecycle(sessionId)
    const reloadGeneration = (historyReloadGenerations.get(sessionId) ?? 0) + 1
    historyReloadGenerations.set(sessionId, reloadGeneration)
    historyReloadControllers.get(sessionId)?.abort()
    const controller = new AbortController()
    historyReloadControllers.set(sessionId, controller)
    try {
      if (retry) {
        if (!isCurrentRewindHost(retry.host)) return skipReload()
        set(state => ({ sessions: updateSessionIn(state.sessions, sessionId, () => ({ historyStatus: 'loading', historyError: null })) }))
      }
      const sessionAtReloadStart = get().sessions[sessionId]
      const strictReload = requireApplied || guard?.rewoundMessageId !== undefined
      const requestedMutationEpoch = historyReadEpoch(sessionAtReloadStart, strictReload)
      const pendingLoad = historyLoadsInFlight.get(sessionId)
      if (pendingLoad?.lifecycleGeneration === lifecycleGeneration) {
        await pendingLoad.promise
      }
      if (owner.aborted || !isCurrentHistoryLifecycle(sessionId, lifecycleGeneration) || controller.signal.aborted) return skipReload()
      historyRecoveryControllers.get(sessionId)?.abort()
      historyRecoveryControllers.delete(sessionId)
      // A reload can queue behind a cold load. Capture snapshot baselines only
      // after that load settles so its REST state is not mistaken for a live
      // mutation that should override the newer reload response.
      const sessionAtFetchStart = get().sessions[sessionId]
      const taskStoreAtFetchStart = useCLITaskStore.getState()
      const requestedTokenUsage = sessionAtFetchStart?.tokenUsage
      const requestedActiveGoalRevision =
        sessionAtFetchStart?.activeGoalRevision ?? 0
      const requestedTaskStoreSessionId = taskStoreAtFetchStart.sessionId
      const requestedTasks = taskStoreAtFetchStart.tasks
      const requestedGoalEventIds = new Set(
        (sessionAtFetchStart?.messages ?? [])
          .filter((message) => message.type === 'goal_event')
          .map((message) => message.id),
      )
      const {
        uiMessages,
        page,
        historyComplete,
        activeGoal,
        restoredNotifications,
        restoredBackgroundTasks,
        lastTodos,
        hasMessagesAfterTaskCompletion,
        tokenUsage,
      } = await fetchAndMapSessionHistory(
        sessionId,
        sessionOwnedActivityToolUseIds(get().sessions[sessionId]),
        controller.signal,
      )
      // A partial reload merges existing rows. It cannot prove that a rewound
      // turn disappeared, so strict callers must keep their draft for retry.
      if (requireApplied && !historyComplete) return skipReload()
      const removed = recovery?.messageId ?? guard?.rewoundMessageId
      if (removed && containsRewoundPrompt(uiMessages, removed)) return skipReload()
      if (
        owner.aborted ||
        (recovery && !isCurrentRewindHost(recovery.host)) ||
        !isCurrentHistoryLifecycle(sessionId, lifecycleGeneration) ||
        historyReloadGenerations.get(sessionId) !== reloadGeneration
      ) return skipReload()

      if (guard) {
        const current = get().sessions[sessionId]
        if (
          !current ||
          current.chatState !== 'idle' ||
          current.isPreparingTurn || current.pendingStop || hasPendingPermissionRequests(current) ||
          (requireApplied && (!approvalConnectionReady(current) || current.isSwitchingProject)) ||
          current.turnStartRevision !== sessionAtReloadStart?.turnStartRevision ||
          historyReadEpoch(current, strictReload) !== requestedMutationEpoch
        ) {
          return skipReload()
        }
      }

      let historyApplied = false
      set((state) => {
        if (!isCurrentHistoryLifecycle(sessionId, lifecycleGeneration)) return state
        const session = state.sessions[sessionId]
        if (!session) return state
        if (session.elapsedTimer) clearInterval(session.elapsedTimer)
        const backgroundAgentTasks = mergeBackgroundAgentTaskRecords(
          session.backgroundAgentTasks ?? {},
          restoredBackgroundTasks,
        )
        // Keep new goal events and unconfirmed saves without carrying stale
        // foreground output into the authoritative reply. A rewind replaces
        // even unconfirmed rows from the removed turn.
        const liveEvents = session.messages.filter((message) =>
          (message.type === 'goal_event' && !requestedGoalEventIds.has(message.id)) ||
          (!strictReload && memoryReceiptSources.get(message) === 'live'))
        const tokenUsageChangedWhileLoading =
          session.tokenUsage !== requestedTokenUsage
        // A bounded read may omit oversized records (including tool calls).
        // It cannot authoritatively delete rows already received over the live
        // connection when a stopped turn is reconciled with its transcript.
        const reloadedMessages = !historyComplete
          ? mergeColdRestoredHistoryIntoLiveMessages(
              uiMessages,
              unchangedExceptForMemoryReceipts(session.messages, sessionAtFetchStart?.messages)
                ? dropDuplicateTranscriptTextMessages(
                    mergeRestoredTranscriptMessageIds(session.messages, uiMessages, session.pendingCliInputs),
                  )
                : session.messages,
            )
          : liveEvents.length > 0
          ? mergeColdRestoredHistoryIntoLiveMessages(uiMessages, liveEvents)
          : uiMessages
        const messages = mergeBackgroundTaskMessages(
          reloadedMessages,
          backgroundAgentTasks,
        )
        const agentTaskNotifications = mergeAgentTaskNotificationRecords(
          session.agentTaskNotifications,
          restoredNotifications,
          backgroundAgentTasks,
        )
        const nextTokenUsage = tokenUsageChangedWhileLoading
          ? session.tokenUsage
          : tokenUsage ?? session.tokenUsage
        rebasePreHydrationBoundaryAfterHistoryApply(
          sessionId,
          session,
          {
            messages,
            tokenUsage: nextTokenUsage,
            backgroundAgentTasks,
            agentTaskNotifications,
          },
        )
        durableHistoryRows.set(sessionId, new WeakSet(uiMessages))
        historyApplied = true
        return {
          sessions: updateSessionIn(state.sessions, sessionId, () => ({
            historyStatus: 'ready',
            rewindHistoryRetry: undefined,
            historyPage: page,
            ...cliInputsAfterHistory(session, uiMessages),
            historyWindowed: !historyComplete,
            historyRecoveryStatus: historyComplete ? 'ready' : 'loading',
            historyHydrated: true,
            historyError: null,
            activeGoal: activeGoalAfterHistoryLoad(session, requestedActiveGoalRevision, activeGoal, historyComplete),
            agentTaskNotifications,
            backgroundAgentTasks,
            tokenUsage: nextTokenUsage,
            chatState: 'idle',
            activeThinkingId: null,
            ...EMPTY_TOOL_STREAM,
            ...EMPTY_TEXT_STREAM,
            pendingPermission: null,
            pendingPermissions: {},
            runtimeApprovals: undefined,
            pendingComputerUsePermission: null,
            pendingComputerUsePermissions: {},
            elapsedTimer: null,
            statusVerb: '',
            apiRetry: null,
            streamingFallback: null,
            ...reconcilePendingBackgroundTaskStopFailures(
              session,
              backgroundAgentTasks,
              messages,
            ),
          })),
        }
      })

      if (!historyApplied || controller.signal.aborted) return skipReload()
      if (!historyComplete && page) void recoverSessionHistory(sessionId, page.sourceVersion, requestedActiveGoalRevision)
      const terminalReconnectBoundary = terminalReconnectHistoryBoundaries.get(sessionId)
      if (
        terminalReconnectBoundary?.lifecycleGeneration === lifecycleGeneration &&
        !terminalReconnectBoundary.preHydrationGap
      ) {
        terminalReconnectHistoryBoundaries.delete(sessionId)
      }
      if (
        isCurrentHistoryLifecycle(sessionId, lifecycleGeneration) &&
        historyReloadGenerations.get(sessionId) === reloadGeneration
      ) {
        const nextReloadCompletionGeneration =
          (historyReloadCompletionGenerations.get(sessionId) ?? 0) + 1
        historyReloadCompletionGenerations.set(
          sessionId,
          nextReloadCompletionGeneration,
        )
        const preHydrationBoundary = terminalReconnectHistoryBoundaries.get(sessionId)
        if (
          preHydrationBoundary?.preHydrationGap === true &&
          preHydrationBoundary.lifecycleGeneration === lifecycleGeneration
        ) {
          // The recovered-socket load belongs after this successful reload.
          // Rebase its completion guard as well as its transcript/reference
          // baselines, otherwise it will reject itself as older than the
          // authoritative reload that completed during the socket gap.
          terminalReconnectHistoryBoundaries.set(sessionId, {
            ...preHydrationBoundary,
            requestedReloadCompletionGeneration: nextReloadCompletionGeneration,
            latestReconnectReloadCompletionGeneration: nextReloadCompletionGeneration,
          })
        }
      }
      const reloadedSession = get().sessions[sessionId]
      if (reloadedSession) {
        if (removed && historyComplete && reloadedSession.messages.length === 0) {
          useSessionStore.getState().updateSessionMessageCount(sessionId, 0)
        }
        const isRunning = reloadedSession.chatState !== 'idle' ||
          hasRunningBackgroundTasks(reloadedSession.backgroundAgentTasks)
        useTabStore.getState().updateTabStatus(
          sessionId,
          isRunning ? 'running' : 'idle',
        )
      }

      const currentTaskStore = useCLITaskStore.getState()
      const taskStoreChangedWhileReloading =
        currentTaskStore.sessionId !== requestedTaskStoreSessionId ||
        currentTaskStore.tasks !== requestedTasks
      if (historyComplete && !taskStoreChangedWhileReloading) {
        if (lastTodos && lastTodos.length > 0) {
          currentTaskStore.setTasksFromTodos(lastTodos, sessionId)
        } else {
          currentTaskStore.setTasksFromTodos([], sessionId)
        }
        if (hasMessagesAfterTaskCompletion) {
          currentTaskStore.markCompletedAndDismissed(sessionId)
        }
        rebasePreHydrationBoundaryAfterTaskHistoryApply(
          sessionId,
          requestedTaskStoreSessionId,
          requestedTasks,
        )
      }
    } catch (error) {
      // A stop failure can arrive before the task history that identifies it.
      // If that history request fails, surface the failure instead of leaving it
      // cached forever waiting for a reconciliation that may never happen.
      set((state) => {
        if (
          !isCurrentHistoryLifecycle(sessionId, lifecycleGeneration) ||
          historyReloadGenerations.get(sessionId) !== reloadGeneration
        ) return state
        const session = state.sessions[sessionId]
        if (!session) return state
        const retryRead = recovery && isCurrentRewindHost(recovery.host) &&
          (retry ? session.rewindHistoryRetry === retry : session.messages === guard?.messages)
        if (!retryRead && Object.keys(session.pendingBackgroundTaskStopFailures ?? {}).length === 0) return state
        return {
          sessions: updateSessionIn(state.sessions, sessionId, current => ({
            ...reconcilePendingBackgroundTaskStopFailures(current, current.backgroundAgentTasks ?? {}, current.messages),
            ...(retryRead && {
              historyStatus: 'error' as const,
              historyError: t('chat.history.loadFailed'),
              rewindHistoryRetry: recovery,
            }),
          })),
        }
      })
      if (options?.requireApplied) throw error
    } finally {
      if (historyReloadControllers.get(sessionId) === controller) historyReloadControllers.delete(sessionId)
    }
  },

  queueComposerPrefill: (sessionId, { expertise, ...prefill }, options) => {
    set((state) => {
      const session = state.sessions[sessionId] ?? (
        options?.restoreMissingSession ? createDefaultSessionState(sessionId) : undefined
      )
      if (!session) return state
      return {
        sessions: {
          ...state.sessions,
          [sessionId]: {
            ...session,
            composerPrefill: { ...prefill, ...expertiseSnapshot(expertise), nonce: ++composerPrefillNonce },
          },
        },
      }
    })
  },

  discardUnconfirmedUserMessage: (sessionId, messageId) => {
    const session = get().sessions[sessionId]
    if (!session || session.chatState !== 'idle' || !approvalConnectionReady(session)) return false
    const index = session.messages.findIndex((message) => message.id === messageId)
    if (!unconfirmedUserAction(session.messages[index], session.pendingCliInputs)) return false
    const answered = session.messages.slice(index + 1).some((later) =>
      later.type === 'user_text' ||
      later.type === 'assistant_text' ||
      later.type === 'tool_use' ||
      later.type === 'tool_result' ||
      later.type === 'error')
    if (answered) return false
    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, (current) => ({
        messages: current.messages.slice(0, index),
        pendingCliInputs: current.pendingCliInputs?.filter(input => input.id !== messageId),
        historyMutationEpoch: (current.historyMutationEpoch ?? 0) + 1,
      })),
    }))
    return true
  },

  clearComposerPrefill: (sessionId, nonce) => {
    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, (session) => {
        if (nonce !== undefined && session.composerPrefill?.nonce !== nonce) return {}
        // A delayed recovery stays attached to its own text until the editor accepts it.
        const prefill = session.composerPrefill
        return {
          composerPrefill: null,
          ...(prefill && prefill.mode !== 'append' && { composerExpertise: prefill.expertise }),
        }
      }),
    }))
  },

  queueComposerInsertion: (sessionId, insertion) => {
    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, () => ({
        composerInsertion: {
          ...insertion,
          nonce: Date.now(),
        },
      })),
    }))
  },

  clearComposerInsertion: (sessionId, nonce) => {
    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, (session) => {
        if (nonce !== undefined && session.composerInsertion?.nonce !== nonce) return {}
        return { composerInsertion: null }
      }),
    }))
  },

  setComposerDraft: (sessionId, draft) => {
    set((state) => {
      const session = state.sessions[sessionId] ?? createDefaultSessionState(sessionId)
      return {
        sessions: {
          ...state.sessions,
          [sessionId]: {
            ...session,
            composerDraft: draft,
          },
        },
      }
    })
  },

  setComposerExpertise: (sessionId, selection) => {
    const composerExpertise = parseExpertiseSelection(selection)
    set(s => ({ sessions: updateSessionIn(s.sessions, sessionId, () => ({ composerExpertise })) }))
  },

  clearComposerDraft: (sessionId) => {
    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, () => ({
        composerDraft: null,
        composerExpertise: undefined,
      })),
    }))
  },

  setRepositoryLaunchDraft: (sessionId, draft) => {
    set((state) => {
      const session = state.sessions[sessionId] ?? createDefaultSessionState(sessionId)
      return {
        sessions: {
          ...state.sessions,
          [sessionId]: {
            ...session,
            repositoryLaunchDraft: draft,
          },
        },
      }
    })
  },

  clearRepositoryLaunchDraft: (sessionId) => {
    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, () => ({
        repositoryLaunchDraft: null,
      })),
    }))
  },

  setSwitchingProject: (sessionId, switching) => {
    set(state => ({
      sessions: updateSessionIn(state.sessions, sessionId, () => ({ isSwitchingProject: switching })),
    }))
  },

  setPreparingTurn: (sessionId, preparing) => {
    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, () => ({
        isPreparingTurn: preparing,
      })),
    }))
  },

  queueUserMessage: (sessionId, { expertise, ...message }) => {
    const id = `queued-user-${Date.now()}-${Math.random().toString(36).slice(2)}`
    set((state) => {
      const session = state.sessions[sessionId] ?? createDefaultSessionState(sessionId)
      const item = {
        ...message, ...expertiseSnapshot(expertise), id, createdAt: Date.now(),
        ...(session.phoneMutationPending && { paused: true }),
        ...(message.recoveredFromRewind && { paused: true, [rewindHost]: message[rewindHost] ?? captureRewindHost() }),
      }
      const queue = session.queuedUserMessages ?? []
      return {
        sessions: {
          ...state.sessions,
          [sessionId]: {
            ...session,
            queuedUserMessages: message.firstSend ? [item, ...queue] : [...queue, item],
          },
        },
      }
    })
    return id
  },

  setQueuedUserMessageEdit: (sessionId, messageId, edit) => {
    const current = get().sessions[sessionId]?.queuedEdit
    if (!edit && current?.id === messageId && current.originalAccepted) {
      return get().removeQueuedUserMessage(sessionId, messageId)
    }
    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, (session) => {
        if (session.queuedEdit && session.queuedEdit.id !== messageId) return {}
        if (!session.queuedUserMessages?.some(message => message.id === messageId)) return {}
        return {
          queuedEdit: edit && { ...session.queuedEdit, id: messageId, ...edit },
          ...(edit && session.awaitingRuntime?.message?.id === messageId && {
            awaitingRuntime: { ...session.awaitingRuntime, message: undefined },
          }),
        }
      }),
    }))
  },

  updateQueuedUserMessage: (sessionId, messageId, edit) => {
    const session = get().sessions[sessionId]
    const queued = session?.queuedUserMessages?.find(message => message.id === messageId)
    const { text, mentions, modelText } = typeof edit === 'string' ? { text: edit, mentions: [], modelText: edit } : edit
    const displayContent = text.trim()
    if (!session || !queued || !displayContent) return false
    const prefix = queued.composer?.prefix ?? legacyQueuedPrefix(queued)
    const originalSkill = queued.composer?.slashSkill
    const body = modelText.trim()
    const slashSkill = originalSkill && body.split(/\s/, 1)[0] === '/' + originalSkill.name ? originalSkill : undefined
    const content = prefix + (slashSkill ? slashSkill.modelText + body.slice(slashSkill.name.length + 1) : body)
    const sessionReferences = getSessionReferences(text, mentions)
    const unchanged = content === queued.content &&
      sessionReferences.length === (queued.sessionReferences?.length ?? 0) &&
      sessionReferences.every((ref, index) => ref.sessionId === queued.sessionReferences?.[index]?.sessionId)
    if (unchanged && (queued.recoveredFromRewind || (session.queuedEdit?.id === messageId && session.queuedEdit.originalAccepted))) {
      // Keep the exact object that owns the outstanding receipt.
      get().setQueuedUserMessageEdit(sessionId, messageId)
      return true
    }
    const ultracode = queued.ultracode && useSettingsStore.getState().workflowKeywordTriggerEnabled && hasWorkflowKeyword(displayContent)
    const selectedCommand = matchPromptCommand(content, queued.selectedCommand)
    if (!checkUserMessageBudget(userMessageFrame(
      content, queued.attachments, sessionReferences, ultracode, queued.expertise, selectedCommand,
    ))) return false
    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, (session) => ({
        ...(session.queuedEdit?.id === messageId && { queuedEdit: undefined }),
        ...(session.awaitingRuntime?.message?.id === messageId && {
          awaitingRuntime: { ...session.awaitingRuntime, message: undefined },
        }),
        queuedUserMessages: (session.queuedUserMessages ?? []).map((message) =>
          message.id === messageId
            ? {
                ...message,
                ...(message.interruptedCli && { interruptedCli: true as const }),
                composer: { text, mentions, prefix, slashSkill },
                selectedCommand,
                content,
                sessionReferences,
                ultracode,
                displayContent,
                hideDisplayContent: false,
              }
            : message),
      })),
    }))
    return true
  },

  removeQueuedUserMessage: (sessionId, messageId) => {
    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, (session) => ({
        ...(session.queuedEdit?.id === messageId && { queuedEdit: undefined }),
        ...(session.awaitingRuntime?.message?.id === messageId && {
          awaitingRuntime: { ...session.awaitingRuntime, message: undefined },
        }),
        queuedUserMessages: (session.queuedUserMessages ?? []).filter((message) => message.id !== messageId),
      })),
    }))
  },

  sendQueuedUserMessage: (sessionId, messageId, draft) => {
    const session = get().sessions[sessionId]
    const queued = session?.queuedUserMessages?.find(message => message.id === messageId)
    if (!session || !queued || !canSendQueueEntry(sessionId, session, queued)) return false
    const workspace = getPhoneWorkspace()
    if (draft && (queued.recoveredFromRewind || (queued.paused && workspace))) return false
    if (!promptConnectionReady(sessionId)) return false
    const runtime = session.antigravity?.state === 'active'
    if (!runtime && unavailableCliRoute(sessionId)) return false
    const choice = useSessionRuntimeStore.getState().selections[sessionId]
    const requestId = !runtime && confirmedAccountRequest(session, choice)
    if (!runtime && choice && needsRuntimeReceipt(sessionId, choice) &&
        !requestId && (session.chatState !== 'idle' || draft)) return false
    const queuedMessage = queued.delivery && runtime ? { ...queued, id: randomRequestId(), delivery: undefined }
      : draft ? { ...draft, ...expertiseSnapshot(draft.expertise), id: queued.id, createdAt: queued.createdAt } : queued
    if (queuedMessage.expertise?.ids.length && !supportsSessionExpertise(sessionId, session)) {
      useUIStore.getState().addToast({ type: 'error', message: t('expertise.unavailable') })
      return false
    }
    const frame = userMessageFrame(
      queuedMessage.content, queuedMessage.attachments, queuedMessage.sessionReferences,
      queuedMessage.ultracode, queuedMessage.expertise, queuedMessage.selectedCommand,
    )
    if (requestId) frame.runtimeRequestId = requestId
    if (runtime && session.chatState !== 'idle') {
      frame.guideId = queuedMessage.id
    } else if (!runtime && session.chatState !== 'idle' && !frame.content.trimStart().startsWith('/')) {
      frame.clientMessageId = wsManager.createClientMessageId?.(sessionId)
    }
    if (!checkUserMessageBudget(frame)) return false

    if (session.chatState === 'idle') {
      const sent = get().sendMessage(
        sessionId,
        queuedMessage.content,
        queuedMessage.attachments,
        {
          queuedMessage: {
            id: queued.id, createdAt: queued.createdAt, firstSend: queued.firstSend,
            ...(queued.recoveredFromRewind && { recoveredFromRewind: true as const }),
          },
          sessionReferences: queuedMessage.sessionReferences,
          composer: queuedMessage.composer,
          ...(frame.selectedCommand && { selectedCommand: frame.selectedCommand }),
          ...(queuedMessage.ultracode ? { ultracode: true } : {}),
          ...(queuedMessage.expertise && { expertise: queuedMessage.expertise }),
          displayContent: queuedMessage.displayContent,
          displayAttachments: queuedMessage.displayAttachments,
          hideDisplayContent: queuedMessage.hideDisplayContent,
        },
      )
      return sent !== false
    }

    const owner = connectionSignal()
    const sendGuide = frame.guideId ? sendRuntimeFrame : sendConnectedFrame
    const onUnknown = workspace ? () => uncertainQueueWrite(sessionId, messageId, workspace, owner, frame) : undefined
    if (!sendGuide(sessionId, frame, onUnknown, () => !owner.aborted && workspace === getPhoneWorkspace() &&
        get().sessions[sessionId] === session && (runtime || (useSessionRuntimeStore.getState().selections[sessionId] === choice &&
          !unavailableCliRoute(sessionId))))) return false
    if (!isCurrentPromptHost(owner, workspace)) return true
    const now = Date.now()
    set((state) => ({
      sessions: updateSessionIn(state.sessions, sessionId, (currentSession) => {
        const pendingText = `${currentSession.streamingText}${consumePendingDelta(sessionId)}`
        const baseMessages = pendingText.trim()
          ? appendAssistantTextMessage(currentSession.messages, pendingText, now, undefined, currentSession.streamingMessageUuid)
          : currentSession.messages
        const messages = appendOptimisticQueuedUserMessage(baseMessages, queuedMessage, now, frame.guideId ?? frame.clientMessageId)
        if (frame.clientMessageId && messages !== baseMessages) rememberCliRetry(messages.at(-1)!, queued)
        return {
          messages,
          ...(frame.clientMessageId && {
            // A manual Guide retry has a fresh identity, even if it is refused
            // before the server assigns its own UUID.
            pendingCliInputs: [...(currentSession.pendingCliInputs ?? []), {
              ...queuedMessage, id: frame.clientMessageId, interruptedCli: undefined,
            }],
          }),
          ...(frame.guideId && { pendingRuntimeGuides: [...(currentSession.pendingRuntimeGuides ?? []), queuedMessage] }),
          queuedUserMessages: (currentSession.queuedUserMessages ?? [])
            .filter((message) => message.id !== messageId),
          ...EMPTY_TEXT_STREAM,
          replaceHistoryOnCompletion: false,
        }
      }),
    }))

    return true
  },

  clearMessages: (sessionId) => {
    advanceHistoryLifecycle(sessionId)
    clearPendingTaskToolUseIds(sessionId)
    clearPendingToolParentUseIds(sessionId)
    clearPendingToolInputDelta(sessionId)
    pendingOwnedTaskEvents.delete(sessionId)
    pendingAgentRunEvents.delete(sessionId)
    activeAgentStreamIdBySession.delete(sessionId)
    retiredAgentStreamIdsBySession.delete(sessionId)
    set((s) => ({ sessions: updateSessionIn(s.sessions, sessionId, () => ({
      messages: [],
      ...EMPTY_RUNTIME_CONFIRMATION,
      scheduledTaskTurn: undefined,
      activeGoal: null,
      lastGeneration: undefined,
      ...EMPTY_GENERATION,
      ...EMPTY_TEXT_STREAM,
      chatState: 'idle',
      historyStatus: 'ready',
      rewindHistoryRetry: undefined,
      historyHydrated: true,
      historyError: null,
      awaitingReconnectSync: false,
      preHydrationSocketGapPending: false,
      apiRetry: null,
      streamingFallback: null,
      replaceHistoryOnCompletion: false,
      queuedUserMessages: [],
      queuedEdit: undefined,
      pendingQueuedMessageId: undefined,
      pendingCliInputs: undefined,
      cliRefusalPendingIdle: undefined,
      pendingRuntimeGuides: undefined,
      pendingRuntimeAttachment: undefined,
      pendingBackgroundContinue: [],
      backgroundContinueNoticeId: undefined,
      promptSuggestion: null,
    })) }))
  },

  dismissPromptSuggestion: (sessionId) => {
    if (!get().sessions[sessionId]?.promptSuggestion) return
    set((s) => ({ sessions: updateSessionIn(s.sessions, sessionId, () => ({ promptSuggestion: null })) }))
  },

  handleServerMessage: (sessionId, msg) => {
    if (usesNativeAgent(get().sessions[sessionId]) && (
      msg.type === 'antigravity_session' || msg.type === 'cli_runtime_applied' ||
      msg.type === 'runtime_config_applied' || msg.type === 'permission_mode_changed' ||
      msg.type === 'permission_request' || msg.type === 'computer_use_permission_request' ||
      msg.type === 'tool_use_complete' || msg.type === 'tool_result' ||
      (msg.type === 'content_start' && msg.blockType !== 'text')
    )) return
    if (msg.type === 'agent_run_event') {
      if (!dispatchAgentRunEvent(sessionId, msg)) {
        bufferAgentRunEvent(sessionId, msg)
      }
      return
    }
    const update = (updater: (session: PerSessionState) => Partial<PerSessionState>) => {
      set((s) => ({ sessions: updateSessionIn(s.sessions, sessionId, updater) }))
    }
    const ensureElapsedTimer = () => {
      const session = get().sessions[sessionId]
      if (!session || session.elapsedTimer) return
      const timer = setInterval(() => {
        set((st) => ({
          sessions: updateSessionIn(st.sessions, sessionId, (sess) => ({
            elapsedSeconds: sess.elapsedSeconds + 1,
          })),
        }))
      }, 1000)
      update(() => ({ elapsedTimer: timer }))
    }
    const clearElapsedTimer = () => {
      const session = get().sessions[sessionId]
      if (!session?.elapsedTimer) return
      clearInterval(session.elapsedTimer)
      update(() => ({ elapsedTimer: null }))
    }

    switch (msg.type) {
      case 'connected':
        // A restarted server begins its own sequence of applied configurations.
        update(session => ({
          inputAttemptIds: msg.sessionId === sessionId && msg.inputAttemptIds === true,
          runtimeRequestIds: msg.sessionId === sessionId && msg.runtimeRequestIds === true,
          // An initial config can be queued at socket open, before the first
          // handshake. A second handshake always retires that request.
          ...((session.runtimeRequestIds !== undefined || msg.sessionId !== sessionId) && { awaitingRuntime: undefined }),
          runtimeApprovals: undefined,
          confirmedRuntime: undefined, confirmedRuntimeRequestId: undefined, runtimeConfigVersion: undefined,
          fastModeStatus: undefined, browserActivities: undefined, stopTurnId: msg.stopTurnId,
        }))
        void useTeamPlanStore.getState().refresh(sessionId)
        // Team lifecycle broadcasts are transition-only. A reconnect must
        // reconcile against the durable workbench so missed update/delete or
        // same-name recreate events cannot leave a live cache authoritative.
        void useTeamStore.getState().fetchTeamForSession(sessionId, { force: true })
        break

      case 'stop_accepted': {
        const session = get().sessions[sessionId]
        const pending = session?.pendingStop
        if (!session || !pending) break
        // The receipt acknowledges the old target only. A replay from another
        // client can arrive without this socket ever seeing its thinking status.
        const replaced = pending.historyMutationEpoch !== historyReadEpoch(session) &&
          (!pending.turnId || lastTranscriptUserMessageId(session) !== pending.turnId)
        if (pending.turnId !== (session.stopTurnId ?? null) || replaced ||
            stopApprovals(session).some(request => !pending.approvals.has(request))) {
          const message = t('chat.stopTargetChanged')
          update(() => ({ pendingStop: undefined }))
          pending.finish(message)
          if (pending.notifyOnFailure) useUIStore.getState().addToast({ type: 'error', message })
          break
        }
        applyGenerationStop(sessionId)
        pending.finish()
        break
      }

      case 'session_state': {
        update(session => ({
          stopTurnId: msg.stopTurnId ?? null,
          ...(msg.turnState === 'running' && { turnStartRevision: (session.turnStartRevision ?? 0) + 1 }),
        }))
        let session = get().sessions[sessionId]
        if (!session) break
        const automaticReconnectSnapshot = session.awaitingReconnectSync === true
        const recoveredPreHydrationSocketGap =
          automaticReconnectSnapshot &&
          session.preHydrationSocketGapPending === true
        if (recoveredPreHydrationSocketGap) {
          // Keep the first cold REST useful while the transport is unavailable.
          // Once sync_state arrives, move the boundary captured at gap start to
          // a fresh lifecycle. Do not rebuild it from the now-visible cache:
          // user/error rows received before sync are post-boundary live state.
          const previousLifecycleGeneration = currentHistoryLifecycle(sessionId)
          const preHydrationBoundary = terminalReconnectHistoryBoundaries.get(sessionId)
          const nextLifecycleGeneration = advanceHistoryLifecycle(sessionId)
          if (
            preHydrationBoundary?.preHydrationGap === true &&
            preHydrationBoundary.lifecycleGeneration === previousLifecycleGeneration
          ) {
            terminalReconnectHistoryBoundaries.set(sessionId, {
              ...preHydrationBoundary,
              lifecycleGeneration: nextLifecycleGeneration,
              preHydrationGap: false,
            })
          } else {
            // Defensive fallback for legacy/incomplete state. New gaps always
            // install their dormant boundary in the connection-state callback.
            ensureTerminalReconnectHistoryBoundary(sessionId, session, {
              activated: false,
            })
          }
          session = {
            ...session,
            historyStatus: 'idle',
            historyHydrated: false,
            historyError: null,
            preHydrationSocketGapPending: false,
          }
          update(() => ({
            historyStatus: 'idle',
            historyHydrated: false,
            historyError: null,
            preHydrationSocketGapPending: false,
          }))
        }
        const shouldBackfillSessionHistory = session.historyHydrated !== true
        const historyBootstrapDisabled = session.historyBootstrapDisabled === true
        if (automaticReconnectSnapshot) {
          update(() => ({
            awaitingReconnectSync: false,
            preHydrationSocketGapPending: false,
          }))
          session = {
            ...session,
            awaitingReconnectSync: false,
            preHydrationSocketGapPending: false,
          }
        }

        let reconciledBackgroundTaskSnapshot = false
        if (msg.activeBackgroundTaskIds !== undefined) {
          const snapshot = useWorkflowStore.getState().syncActiveTasks(sessionId, msg.activeBackgroundTaskIds)
          const activity = pruneWorkflowActivity(sessionId, session)
          if (activity) session = { ...session, ...activity }
          const previousTasks = session.backgroundAgentTasks ?? {}
          const activeTaskIds = resolveActiveBackgroundTaskIds(
            new Set(snapshot), previousTasks, session.agentTaskNotifications,
          )
          const reconciled = reconcileBackgroundAgentTasksWithActiveSnapshot(
            previousTasks,
            activeTaskIds,
            Date.now(),
          )
          const reconciledNotifications =
            clearAgentTaskNotificationsForActiveSnapshot(
              session.agentTaskNotifications,
              activeTaskIds,
            )
          reconciledBackgroundTaskSnapshot = !!activity || reconciled.changed
          recordReconnectBackgroundTaskSnapshot(
            sessionId,
            previousTasks,
            reconciled.tasks,
            activeTaskIds,
          )
          if (
            reconciledBackgroundTaskSnapshot ||
            reconciledNotifications !== session.agentTaskNotifications
          ) {
            // Automatic backfill uses the original row references to discard its baseline.
            const syncCards = reconciled.changed && (!automaticReconnectSnapshot || historyBootstrapDisabled)
            const messages = syncCards ? session.messages.map(row => {
              if (row.type !== 'background_task') return row
              const task = reconciled.tasks[row.task.taskId]
              return task && task !== previousTasks[row.task.taskId] ? { ...row, task } : row
            }) : session.messages
            const changes = {
              ...activity,
              messages,
              backgroundAgentTasks: reconciled.tasks,
              agentTaskNotifications: reconciledNotifications,
            }
            update(() => changes)
            session = { ...session, ...changes }
          }
        }

        if (msg.turnState === 'running') {
          // Raw deltas are not replayable across a socket gap. Discard the
          // uncommitted attempt instead of appending new deltas (or a missed
          // stream_retry attempt) to stale text/tool JSON. Persisted completed
          // messages are merged back below while the turn remains running.
          consumePendingDelta(sessionId)
          clearPendingToolInputDelta(sessionId)
          clearPendingTaskToolUseIds(sessionId)
          clearPendingToolParentUseIds(sessionId)
          update((current) => {
            const startIndex = Math.max(
              0,
              Math.min(
                current.streamAttemptStartIndex ?? current.messages.length,
                current.messages.length,
              ),
            )
            return {
              messages: [
                ...current.messages.slice(0, startIndex),
                ...current.messages.slice(startIndex).filter((message) =>
                  message.type !== 'assistant_text' &&
                  message.type !== 'thinking' &&
                  !(message.type === 'tool_use' && message.isPending)),
              ],
              chatState: hasPendingPermissionRequests(current) ? 'permission_pending' : 'thinking',
              ...EMPTY_GENERATION,
              ...EMPTY_TEXT_STREAM,
              ...EMPTY_TOOL_STREAM,
              activeThinkingId: null,
              streamingResponseChars:
                current.streamAttemptStartResponseChars ?? current.streamingResponseChars,
              streamAttemptStartIndex: undefined,
              streamAttemptStartResponseChars: undefined,
              apiRetry: null,
              streamingFallback: null,
              statusVerb: '',
              replaceHistoryOnCompletion: true,
            }
          })
          useTabStore.getState().updateTabStatus(sessionId, 'running')
          ensureElapsedTimer()
          // A fresh running snapshot keeps the dormant reconnect boundary as
          // revision/reference guards, but does not discard its message ids.
          // An already-activated boundary (a failed terminal backfill followed
          // by a new turn) remains authoritative across this retry as well.
          if (!historyBootstrapDisabled) void get().loadHistory(sessionId)
          break
        }

        if (session.chatState === 'idle') {
          if (reconciledBackgroundTaskSnapshot) {
            useTabStore.getState().updateTabStatus(
              sessionId,
              hasRunningBackgroundTasks(session.backgroundAgentTasks) ? 'running' : 'idle',
            )
          }
          if (automaticReconnectSnapshot) {
            // An idle reconnect snapshot is authoritative for everything that
            // predates it. Preserve only rows that arrive after the REST
            // request starts, including concurrent SubAgent progress.
            ensureTerminalReconnectHistoryBoundary(sessionId, session)
            if (!historyBootstrapDisabled) {
              void get().loadHistory(sessionId, { mode: 'terminal-reconnect' })
            }
          } else if (
            !historyBootstrapDisabled &&
            (
            reconciledBackgroundTaskSnapshot ||
            hasRunningSubagentTasks(session.backgroundAgentTasks) ||
            session.stopAllSubagentsRequested
            )
          ) {
            // A terminal task event may have been persisted while this renderer
            // was offline. Reconcile it without overwriting a newly started turn.
            void get().reloadHistory(sessionId, {
              messages: session.messages,
              backgroundAgentTasks: session.backgroundAgentTasks,
            })
          } else if (!historyBootstrapDisabled && shouldBackfillSessionHistory) {
            // The connection-state callback advances the lifecycle on an
            // automatic reconnect. Wait for sync_state before choosing the
            // history path so running and idle snapshots cannot race two
            // separate REST requests.
            void get().loadHistory(sessionId)
          }
          break
        }

        const text = `${session.streamingText}${consumePendingDelta(sessionId)}`
        clearPendingToolInputDelta(sessionId)
        clearPendingTaskToolUseIds(sessionId)
        clearPendingToolParentUseIds(sessionId)
        if (session.elapsedTimer) clearInterval(session.elapsedTimer)
        const messagesWithText = text.trim()
          ? appendAssistantTextMessage(session.messages, text, Date.now(), undefined, session.streamingMessageUuid)
          : session.messages
        const stoppedMessages = markPendingToolUseMessagesStopped(messagesWithText)
        update(() => ({
          messages: stoppedMessages,
          ...(session.pendingQueuedMessageId && recoverRuntimeInputs(session, stoppedMessages)),
          pendingQueuedMessageId: preparingCliHead(session)?.id,
          ...EMPTY_GENERATION,
          chatState: hasPendingPermissionRequests(session) ? 'permission_pending' : 'idle',
          activeThinkingId: null,
          ...EMPTY_TOOL_STREAM,
          elapsedTimer: null,
          statusVerb: '',
          apiRetry: null,
          streamingFallback: null,
          ...EMPTY_TEXT_STREAM,
        }))
        const reconciledSession = get().sessions[sessionId]
        const hasRunningBackgroundAgents = hasRunningBackgroundTasks(
          reconciledSession?.backgroundAgentTasks,
        )
        useTabStore.getState().updateTabStatus(
          sessionId,
          hasRunningBackgroundAgents ? 'running' : 'idle',
        )
        // The terminal event may have arrived while this renderer was offline.
        // Drop the stale baseline for the completed foreground turn, then merge
        // durable history with only rows that arrive after this request starts.
        // This keeps concurrent SubAgent progress or a newly started turn.
        if (reconciledSession && automaticReconnectSnapshot) {
          ensureTerminalReconnectHistoryBoundary(sessionId, reconciledSession)
          if (!reconciledSession.historyBootstrapDisabled) {
            void get().loadHistory(sessionId, { mode: 'terminal-reconnect' })
          }
        } else if (reconciledSession && !reconciledSession.historyBootstrapDisabled) {
          void get().reloadHistory(sessionId, {
            messages: reconciledSession.messages,
            backgroundAgentTasks: reconciledSession.backgroundAgentTasks,
          })
        }
        break
      }

      case 'input_turn_start':
      case 'input_turn_snapshot': {
        const session = get().sessions[sessionId]
        // A background command can start a distinct batch with no user UUID.
        if (!session || (msg.type === 'input_turn_snapshot' && !msg.messageUuids.length)) break
        const consumed = new Set(msg.messageUuids)
        if (!settleFirstDraft(sessionId, consumed)) break
        const owner = connectionSignal()
        const workspace = getPhoneWorkspace()
        confirmCliReviews(sessionId, session, consumed)
        const current = get().sessions[sessionId]
        if (!current || !isCurrentPromptHost(owner, workspace)) break
        const changes = confirmCliInputs(current, uuid => consumed.has(uuid))
        for (const item of current.queuedUserMessages ?? []) {
          const inputId = phoneInputIds.get(item)
          const uuid = queuedReplayId(item)
          if (inputId && uuid && consumed.has(uuid)) {
            changes.messages = appendReceivedQueueRow(changes.messages ?? current.messages, item, inputId, uuid)
          }
        }
        if (Object.keys(changes).length) update(() => changes)
        break
      }

      case 'status': {
        const current = get().sessions[sessionId]
        // ACP emits an idle status after message_complete. By then this client
        // may already have written the next prompt, before its first replay.
        if (msg.state === 'idle' && current?.pendingQueuedMessageId && current.antigravity?.state === 'active') break
        if (msg.state === 'idle') clearPendingToolInputDelta(sessionId)
        const head = current?.pendingQueuedMessageId
        // An untagged status may be a peer's stop target. Only use the head
        // as a fallback when the socket sent it without a client ID.
        const replayId = msg.clientMessageId ?? (current?.pendingCliInputs?.some(input => input.id === head) ? undefined : head)
        let interrupted: ReturnType<typeof identifyInterruptedInput>
        if (current && msg.state === 'thinking' && msg.clientMessageId && msg.stopTurnId) {
          const owner = connectionSignal()
          const workspace = getPhoneWorkspace()
          rememberFirstTurn(sessionId, msg.clientMessageId, msg.stopTurnId)
          if (!isCurrentPromptHost(owner, workspace)) break
          interrupted = identifyInterruptedInput(sessionId, current, msg.clientMessageId, msg.stopTurnId)
          if (interrupted && !isCurrentPromptHost(owner, workspace)) break
        }
        if (msg.stopTurnId && replayId && current && !current.pendingRuntimeAttachment) {
          const row = current.messages.find(item => item.id === replayId)
          if (row && !expectedReplayIds.has(row)) expectedReplayIds.set(row, msg.stopTurnId)
        }
        // A new attempt only starts once the previous one committed or was
        // retried, so its task bar change is no longer undoable.
        if (msg.attemptStart) taskBarBeforeAttemptBySession.delete(sessionId)
        update((session) => {
          const pendingText = `${session.streamingText}${consumePendingDelta(sessionId)}`
          const hasPendingStreamText =
            session.chatState === 'streaming' && pendingText.trim().length > 0
          // Background task progress can arrive while the assistant is still
          // streaming one markdown reply. Keep that turn intact so we do not
          // split formatting markers (for example backticks/strong markers)
          // across separate bubbles.
          const preserveStreamingTurn = hasPendingStreamText && msg.state !== 'idle' && msg.state !== 'compacting'
          const shouldFlush = hasPendingStreamText && (msg.state === 'idle' || msg.state === 'compacting')
          let nextMessages = session.messages
          if (msg.state === 'idle' && session.activeToolUseId) {
            nextMessages = stopToolInput(nextMessages)
          }
          if (shouldFlush) {
            nextMessages = appendAssistantTextMessage(nextMessages, pendingText, Date.now(), undefined, session.streamingMessageUuid)
          }
          if (msg.state === 'compacting') {
            nextMessages = upsertCompactingSummaryFromStatus(
              nextMessages,
              msg.compactProgress,
              Date.now(),
            )
          } else {
            nextMessages = dropTailCompactingCompactSummary(nextMessages)
          }
          // Results handed back mid-turn ride the next attempt of that turn.
          // An attempt that starts while idle was opened by the results alone.
          const continueTasks = msg.attemptStart ? session.pendingBackgroundContinue ?? [] : []
          const notice = continueTasks.length > 0 && session.chatState === 'idle'
            ? buildBackgroundContinueMessage(continueTasks, Date.now())
            : null
          if (notice) nextMessages = [...nextMessages, notice]
          return {
            ...(continueTasks.length > 0 ? { pendingBackgroundContinue: [] } : {}),
            ...(notice ? { backgroundContinueNoticeId: notice.id } : {}),
            chatState: preserveStreamingTurn ? 'streaming' : msg.state,
            liveGeneration: msg.state === 'thinking' || msg.state === 'streaming'
              ? session.liveGeneration ?? { startedAt: Date.now(), initialChars: session.streamingResponseChars }
              : undefined,
            ...(msg.state === 'idle' && EMPTY_GENERATION),
            ...(session.chatState === 'idle' && msg.state === 'thinking' && {
              runtimeStartChars: session.streamingResponseChars,
            }),
            stopTurnId: msg.state === 'idle' ? null : msg.stopTurnId ?? session.stopTurnId,
            ...(session.cliRefusalPendingIdle && { cliRefusalPendingIdle: undefined }),
            ...(msg.state === 'idle' && !session.cliRefusalPendingIdle && !getPhoneWorkspace() && {
              pendingCliInputs: session.pendingCliInputs?.filter(input => input.messageUuid),
            }),
            ...(msg.state === 'thinking' && msg.clientMessageId && msg.stopTurnId && {
              ...(interrupted && {
                queuedUserMessages: session.queuedUserMessages?.map(item =>
                  item === interrupted.pending ? interrupted.identified : item),
              }),
              pendingCliInputs: session.pendingCliInputs?.map(input => input.id === msg.clientMessageId && !input.messageUuid
                ? { ...input, messageUuid: msg.stopTurnId! } : input),
            }),
            ...(msg.state !== 'idle' && (session.chatState === 'idle' || (msg.stopTurnId && msg.stopTurnId !== session.stopTurnId)) && {
              turnStartRevision: (session.turnStartRevision ?? 0) + 1,
            }),
            statusVerb: msg.state === 'idle'
              ? ''
              : msg.verb && msg.verb !== 'Thinking'
                ? msg.verb
                : '',
            ...(msg.state === 'idle' ? { ...EMPTY_TOOL_STREAM, activeThinkingId: null, nativeStopPending: false } : {}),
            ...(msg.state === 'idle' ? { apiRetry: null, streamingFallback: null } : {}),
            // Any new model activity makes the previous turn's prediction stale.
            ...(msg.state !== 'idle' && session.promptSuggestion ? { promptSuggestion: null } : {}),
            ...(msg.attemptStart ? {
              // An attempt can belong to another window while our head is
              // still preparing. Only its own batch or replay confirms it.
              pendingQueuedMessageId: preparingCliHead(session)?.id,
              streamAttemptStartIndex: session.messages.length,
              streamAttemptStartResponseChars: session.streamingResponseChars,
            } : {}),
            ...(nextMessages !== session.messages ? { messages: nextMessages } : {}),
            ...(shouldFlush ? {
              ...EMPTY_TEXT_STREAM,
            } : pendingText !== session.streamingText ? { streamingText: pendingText } : {}),
          }
        })
        if (msg.state !== 'idle') ensureElapsedTimer()
        if (msg.state === 'idle') {
          clearElapsedTimer()
        }
        // Sync tab status
        useTabStore.getState().updateTabStatus(
          sessionId,
          msg.state === 'idle' && !hasRunningBackgroundTasks(get().sessions[sessionId]?.backgroundAgentTasks)
            ? 'idle'
            : 'running',
        )
        break
      }

      case 'browser_activity': {
        if (msg.sessionId !== sessionId || !Array.isArray(msg.activities)) break
        const activities = msg.activities.filter(event =>
          event?.sessionId === sessionId && event.hostId === 'local' &&
          typeof event.runId === 'string' && typeof event.tabId === 'string' &&
          typeof event.messageId === 'string' && !('image' in event),
        ).slice(-16)
        update(() => ({ browserActivities: activities }))
        break
      }
      case 'runtime_turn': {
        const event = msg.runtime
        const session = get().sessions[sessionId]
        const snapshot = session?.runtimeSnapshot
        if (!session || event?.sessionId !== sessionId || !Number.isSafeInteger(event.seq) || event.seq < 1 ||
            (snapshot && event.runId !== snapshot.runId)) break
        // On connect the server replays approvals before the engine snapshot. A
        // sync can also replay an outstanding request older than the usage seq.
        if (event.kind === 'approval.requested' || event.kind === 'approval.resolved') {
          if (!event.turnId || !event.requestId) break
          const id = `runtime:${event.turnId}:${event.requestId}`
          const current = session.runtimeApprovals?.[id]
          if (session.retiredPermissionInstances?.includes(id) || (current && current.seq > event.seq)) break
          const offer = event.kind === 'approval.requested' && runtimeApproval(event)
          if (offer) {
            update(s => ({ runtimeApprovals: { ...s.runtimeApprovals, [id]: { ...offer, seq: event.seq } } }))
          } else {
            update(s => ({
              ...filterRuntimeApprovals(s, item => item.requestId !== id),
              ...(event.kind === 'approval.resolved' && retirePermissionInstances(s, [{ requestId: id }])),
            }))
          }
          break
        }
        if (event.kind === 'turn.completed' && session.runtimeApprovals) {
          update(s => retireRuntimeApprovals(s, item => item.runId === event.runId && item.seq < event.seq &&
            item.requestId.startsWith(`runtime:${event.turnId}:`)))
        }
        if (session.antigravity?.state !== 'active' || (snapshot && event.seq <= snapshot.seq)) break
        const next = { ...snapshot, runId: event.runId, seq: event.seq }
        if (event.kind === 'usage') {
          if (event.contextUsed !== undefined && event.contextSize) {
            next.contextUsed = event.contextUsed
            next.contextSize = event.contextSize
            next.usageUpdatedAt = event.at
          }
          if (event.cost) next.cost = event.cost
        } else if (event.kind === 'turn.completed') {
          const before = snapshot?.sessionUsage?.outputTokens
          const after = event.sessionUsage?.outputTokens
          const tokens = !session.runtimeOutputGap && before !== undefined && after !== undefined &&
            Number.isSafeInteger(before) && before >= 0 && Number.isSafeInteger(after) && after > before
            ? after - before : undefined
          if (event.sessionUsage) next.sessionUsage = event.sessionUsage
          update(() => ({
            runtimeSnapshot: next,
            runtimeOutputGap: !event.sessionUsage,
            pendingRuntimeOutput: event.reason === 'end_turn'
              ? { tokens, estimate: before === undefined || after === undefined } : undefined,
            liveGeneration: undefined,
          }))
          break
        } else if (event.kind === 'commands.changed' && event.commands) {
          next.commands = event.commands
        } else if (event.kind === 'plan' && event.plan && (!event.removed || event.planId === snapshot?.planId)) {
          next.plan = event.plan
          next.planId = event.removed ? undefined : event.planId
        } else break
        update(() => ({ runtimeSnapshot: next }))
        break
      }

      case 'native_delivery': {
        const session = get().sessions[sessionId]
        const delivery = session?.nativeDelivery
        if (!session || !usesNativeAgent(session) || !msg.messageUuid) break
        const { messageUuid, state } = msg
        if (delivery && (delivery.messageUuid !== messageUuid || delivery.recovered)) break
        // On cold resume the server can repair history from a previous window.
        if (!delivery || !awaitingDelivery(delivery)) {
          if (msg.recovered && session.chatState === 'idle' &&
              session.nativeAgent?.state === 'active' && (!delivery || delivery.state === state)) {
            update(() => ({ nativeDelivery: { messageUuid, state, recovered: true } }))
            reconcileCompletedTranscriptHistory(get, sessionId, true)
          }
          break
        }
        if (state === 'not_sent' && delivery.fromHistory &&
            session.nativeAgent?.state === 'active' && session.chatState === 'idle') {
          // Read the exact saved input only after the original runtime verified non-dispatch.
          stopDeliveryCheck(sessionId)
          const signal = connectionSignal()
          const restoring = { ...delivery, recovered: true }
          update(() => ({ nativeDelivery: restoring }))
          void sessionsApi.getHistoryPage(sessionId, undefined, { signal }).catch(() => undefined).then(page => {
            const current = get().sessions[sessionId]
            if (signal.aborted || current?.nativeDelivery !== restoring) return
            const row = page?.messages.at(-1)
            const restore = current.nativeAgent?.state === 'active' && current.chatState === 'idle' &&
              !current.composerDraft && !current.composerPrefill && !page?.page?.contentTruncated &&
              !page?.page?.omittedOversizedEntries && row?.type === 'user' && row.id === messageUuid &&
              !row.sessionReferences && !row.collaboration && !row.scheduledTask && typeof row.content === 'string' && row.content
            update(() => ({
              nativeDelivery: { messageUuid, state, recovered: true },
              ...(restore && { composerDraft: { input: restore, attachments: [] } }),
            }))
          })
          break
        }
        // A later unknown outcome can follow consumption, but cannot undo it.
        if (state === 'not_sent' && delivery.draft === undefined) break
        if (state === 'accepted' && delivery.state === 'consumed') break
        stopDeliveryCheck(sessionId)
        if (state === 'unknown' || state === 'accepted' || state === 'consumed') {
          update(() => ({ nativeDelivery: {
            ...delivery, state, ...(state !== 'unknown' && { draft: undefined, fromHistory: undefined }),
          } }))
          if (!delivery.queried || (state !== delivery.state && state !== 'unknown')) {
            scheduleDeliveryCheck(sessionId, messageUuid, state === 'unknown' ? 5000 : 30000)
          }
          break
        }

        const unsent = state === 'not_sent'
        if (!['not_sent', 'completed', 'error', 'cancelled'].includes(state)) break
        const draft = unsent && !session.composerDraft && !session.composerPrefill ? delivery.draft : undefined
        const missingReply = session.messages.at(-1)?.type !== 'assistant_text' &&
          !session.streamingText && !pendingDeltaBySession.has(sessionId)
        clearElapsedTimer()
        update(current => ({
          nativeDelivery: { messageUuid, state, recovered: msg.recovered },
          ...(draft && { composerDraft: { input: draft, attachments: [] } }),
          ...(unsent && { messages: current.messages.filter(row => row.id !== messageUuid) }),
          chatState: 'idle',
          statusVerb: '',
          nativeStopPending: false,
        }))
        useTabStore.getState().updateTabStatus(sessionId, 'idle')
        if (!unsent && (msg.recovered || (state === 'completed' && (delivery.queried || missingReply)))) {
          reconcileCompletedTranscriptHistory(get, sessionId, true)
        }
        break
      }

      case 'native_agent_session': {
        const current = get().sessions[sessionId]
        if (!current || isSideChatSession(sessionId)) break
        const external = current.antigravity?.state
        if (external && external !== 'available' && !(external === 'pending' && msg.state === 'resume')) break
        const previous = current.nativeAgent
        if (msg.state === 'available') {
          if (!isDesktopRuntime() || current.messages.length || current.chatState !== 'idle' ||
              (usesNativeAgent(current) && previous?.state !== 'syncing') ||
              useSessionCliRuntimeStore.getState().effectiveBySessionId[sessionId] ||
              useTeamStore.getState().getMemberBySessionId(sessionId) ||
              useSessionStore.getState().sessions.some(row => row.id === sessionId && row.messageCount > 0)) break
          update(() => ({ nativeAgent: { state: 'available', repositoryLaunch: msg.repositoryLaunch } }))
          break
        }
        const bound = msg.state === 'active' || msg.state === 'resume'
        const pending = msg.state === 'resume' && isDesktopRuntime() && !current.nativeDelivery && msg.pendingMessageUuid
        update(() => ({
          ...(pending && { nativeDelivery: { messageUuid: pending, state: 'unknown' as const, fromHistory: true } }),
          nativeAgent: {
            state: msg.state, providerId: msg.providerId ?? previous?.providerId, modelId: msg.modelId ?? previous?.modelId,
            reason: msg.reason, repositoryLaunch: msg.repositoryLaunch ?? previous?.repositoryLaunch,
            resume: bound || previous?.resume,
          },
          ...(bound && {
            ...EMPTY_RUNTIME_CONFIRMATION,
            repositoryLaunchDraft: null, antigravity: undefined, runtimeSnapshot: undefined, ...retireRuntimeApprovals(current),
          }),
        }))
        if (bound && msg.workDir) useSessionStore.getState().updateSessionWorkDir(sessionId, msg.workDir)
        // Opening the original worker may have settled a previously unknown input.
        if (pending || (msg.state === 'active' && previous?.state !== 'active' && current.nativeDelivery?.state === 'unknown')) {
          queryDelivery(sessionId)
        }
        break
      }

      case 'antigravity_session': {
        const previous = get().sessions[sessionId]?.runtimeSnapshot
        if (msg.state === 'active' && msg.snapshot && previous) {
          if (msg.snapshot.runId === previous.runId && previous.seq > msg.snapshot.seq) break
          if (msg.configStatus && msg.snapshot.runId !== previous.runId) break
        }
        const permissionMode = msg.snapshot?.configuration?.permissionMode
        update(session => {
          if (msg.state === 'available' && isEngineUnresolved(session)) return {}
          return {
            antigravity: {
              state: msg.state, modelId: msg.modelId, repositoryLaunch: msg.repositoryLaunch, image: msg.image,
              localSkills: msg.localSkills,
              canConfigure: msg.canConfigure, configStatus: msg.configStatus,
            },
            ...(msg.state !== 'available' && {
              nativeAgent: undefined, ...EMPTY_RUNTIME_CONFIRMATION,
            }),
            ...(permissionMode && { permissionMode }),
            runtimeSnapshot: msg.state === 'active' ? msg.snapshot : undefined,
            ...retireRuntimeApprovals(session, item => msg.state !== 'active' || (!!msg.snapshot && item.runId !== msg.snapshot.runId)),
            runtimeOutputGap: false,
            ...(msg.state !== 'active' || previous?.runId !== msg.snapshot?.runId
              ? { lastGeneration: undefined, ...EMPTY_GENERATION, ...recoverRuntimeInputs(session) } : {}),
            ...(msg.state === 'active' || msg.state === 'resume' ? { repositoryLaunchDraft: null } : {}),
          }
        })
        if (msg.state === 'active' && msg.workDir) useSessionStore.getState().updateSessionWorkDir(sessionId, msg.workDir)
        if (msg.state === 'failed' || msg.configStatus === 'failed') {
          useUIStore.getState().addToast({ type: 'error', message: t('settings.runtime.changeFailed') })
        }
        break
      }

      case 'cli_runtime_applied':
        if (msg.cliRuntimeId === 'bundled' || msg.cliRuntimeId === 'installed') {
          if (get().sessions[sessionId]?.nativeAgent?.state === 'available') update(() => ({ nativeAgent: undefined }))
          const runtime = useSessionCliRuntimeStore.getState()
          runtime.apply(sessionId, msg.cliRuntimeId)
          if (runtime.statusBySessionId[sessionId] !== 'pending' || runtime.requestedBySessionId[sessionId] === msg.cliRuntimeId) {
            // A queued open can resolve to the CLI already selected in another window.
            update(session => {
              const state = session.antigravity?.state
              return state === 'pending' || state === 'failed' ? { antigravity: undefined } : {}
            })
          }
        }
        break

      case 'runtime_config_applied': {
        const initial = get().sessions[sessionId]
        const selected = useSessionRuntimeStore.getState().selections[sessionId]
        const intent = selected && getProviderIntent(selected)
        const waiting = initial?.awaitingRuntime
        const version = initial?.runtimeConfigVersion
        if (msg.runtimeRequestId !== undefined && msg.runtimeRequestId !== waiting?.requestId) break
        if (typeof msg.modelId !== 'string' || !msg.modelId.trim() ||
            (msg.providerId !== null && typeof msg.providerId !== 'string')) break
        const owner = connectionSignal()
        const lifecycle = currentHistoryLifecycle(sessionId)
        const current = (expected: RuntimeSelection | undefined) =>
          !owner.aborted && isCurrentHistoryLifecycle(sessionId, lifecycle) &&
          useSessionRuntimeStore.getState().selections[sessionId] === expected &&
          get().sessions[sessionId]?.awaitingRuntime === waiting
        if (msg.configVersion !== undefined) {
          if (!Number.isSafeInteger(msg.configVersion) || msg.configVersion < 0 ||
              (version !== undefined && msg.configVersion < version)) break
          // Even an unrelated newer snapshot supersedes older receipts.
          if (msg.configVersion !== version) update(() => ({
            runtimeConfigVersion: msg.configVersion,
            ...(initial?.confirmedRuntimeRequestId && { confirmedRuntime: undefined, confirmedRuntimeRequestId: undefined }),
          }))
        }
        if (!current(selected) || intent === 'rejected' || usesNativeAgent(initial) ||
            isEngineUnresolved(initial) || initial?.antigravity?.state === 'active') break
        const matchesSelection = (runtime: RuntimeConfig) =>
          !!selected && selected.providerId === runtime.providerId &&
          selected.modelId === runtime.modelId && selected.effortLevel === runtime.effortLevel &&
          sameRuntimeModes(selected, runtime)
        const matchesCurrentSelection = matchesSelection(msg)
        const correctsCurrentSelection = msg.requestedConfig && matchesSelection(msg.requestedConfig)
        if (waiting) {
          if (!selected || waiting.owner !== owner || waiting.selection !== selected ||
              (!waiting.legacyTarget && typeof intent !== 'object')) break
          // An older host can replay a matching snapshot before correcting the
          // request to a different provider. An untagged frame can only refuse.
          if (!msg.runtimeRequestId && initial?.runtimeRequestIds === false && matchesCurrentSelection) {
            update(() => ({ awaitingRuntime: undefined }))
            if (waiting.message) useUIStore.getState().addToast({ type: 'error', message: t('remoteHost.incompatible') })
            break
          }
          if (!msg.runtimeRequestId && (initial?.runtimeRequestIds || !correctsCurrentSelection || matchesCurrentSelection)) break
          if (msg.runtimeRequestId && initial?.connectionState !== 'connected') break
          const target = waiting.legacyTarget
          const latest = target && expectedLegacyCorrection(sessionId, selected)
          const matchesTarget = target
            ? correctsCurrentSelection && target.providerId === msg.providerId && target.modelId === msg.modelId &&
              latest?.providerId === target.providerId && latest.modelId === target.modelId
            : matchesCurrentSelection && (!msg.requestedConfig || correctsCurrentSelection)
          if (msg.runtimeRequestId && matchesTarget && draftModelLoading(intent)) {
            // The new list may already be visible while its model is still being
            // read. Leave the row paused for a fresh request after the refresh.
            update(() => ({ awaitingRuntime: undefined }))
            break
          }
          if (!msg.runtimeRequestId || !matchesTarget || unavailableCliRoute(sessionId, selected)) {
            rejectAccountSelection(sessionId, selected)
            useUIStore.getState().addToast({ type: 'error', message: t('delegation.unavailable') })
            break
          }
        }
        const adoptRemote = !waiting && !isPendingRuntime(selected) && (msg.configVersion !== undefined || !msg.requestedConfig)
        if (!matchesCurrentSelection && !correctsCurrentSelection && !adoptRemote) break
        if (!waiting?.legacyTarget && selected?.providerId && (
          (selected.providerId !== msg.providerId && rejectCliFallback(selected, msg.modelId, !!correctsCurrentSelection)) ||
          (typeof intent === 'object' && (selected.modelId !== msg.modelId || unavailableCliRoute(sessionId)))
        )) {
          rejectAccountSelection(sessionId, selected)
          useUIStore.getState().addToast({ type: 'error', message: t('delegation.unavailable') })
          break
        }
        // A remote window's snapshot cannot authorize a protected local send.
        if (!waiting && (typeof intent === 'object' || intent === 'protected' || intent === 'restored')) break
        if (!matchesCurrentSelection) {
          const applied: RuntimeSelection = {
            providerId: msg.providerId, modelId: msg.modelId,
            ...(msg.effortLevel && isModelReasoningEffort(msg.effortLevel) ? { effortLevel: msg.effortLevel } : {}),
            ...readRuntimeModes(msg),
          }
          useSessionRuntimeStore.getState().setSelection(sessionId, applied)
          if (!current(applied)) break
        }
        const confirmedRuntime = useSessionRuntimeStore.getState().settleSelection(sessionId)
        if (!current(confirmedRuntime) || (!waiting && confirmedRuntime && typeof getProviderIntent(confirmedRuntime) === 'object')) break
        update((session) => ({
          confirmedRuntime, confirmedRuntimeRequestId: waiting?.requestId, awaitingRuntime: undefined,
          runtimeConfigReadyCount: (session.runtimeConfigReadyCount ?? 0) + 1,
          ...(msg.configVersion !== version || !matchesCurrentSelection
            ? { fastModeStatus: undefined, lastGeneration: undefined, pendingRuntimeOutput: undefined } : {}),
          messages: session.messages.filter((message) => message.type !== 'error' || message.code !== 'RUNTIME_CONFIG_INVALID'),
        }))
        const session = get().sessions[sessionId]
        if (waiting?.message && !owner.aborted && isCurrentHistoryLifecycle(sessionId, lifecycle) &&
            session?.chatState === 'idle' && !session.queuedEdit && session.confirmedRuntime === confirmedRuntime &&
            !usesNativeAgent(session) && !isEngineUnresolved(session) && session.antigravity?.state !== 'active' &&
            !useTeamStore.getState().getMemberBySessionId(sessionId) &&
            !useTabStore.getState().tabs.some(tab => tab.sessionId === sessionId && tab.type === 'subagent') &&
            session.queuedUserMessages?.includes(waiting.message) && !hasPendingPermissionRequests(session) &&
            useSessionRuntimeStore.getState().selections[sessionId] === confirmedRuntime) {
          get().sendQueuedUserMessage(sessionId, waiting.message.id)
        }
        break
      }

      case 'permission_mode_changed': {
        // CLI 是权限模式的真相来源。这里把它恢复/切换后的权威值校正到本地镜像。
        // 注意：只更新本地状态，**不要**走 setSessionPermissionMode —— 那会把
        // set_permission_mode 再回发给 CLI 形成回环。未知模式直接忽略，避免
        // 选择器拿到无法渲染的值。
        const KNOWN_MODES: PermissionMode[] = ['default', 'acceptEdits', 'auto', 'plan', 'bypassPermissions', 'dontAsk']
        if (KNOWN_MODES.includes(msg.mode)) {
          update(() => ({ permissionMode: msg.mode }))
          useSessionStore.getState().updateSessionPermissionMode(sessionId, msg.mode)
        }
        break
      }

      case 'content_start': {
        const session = get().sessions[sessionId]
        if (!session) break
        const existing = msg.blockType === 'tool_use' && msg.toolUseId
          ? findToolUseMessage(session, msg.toolUseId, msg.messageUuid)
          : undefined
        if (existing === null || existing?.isPending === false) break
        if (msg.blockType === 'tool_use' && msg.toolUseId && session.messages.some((row, index) => {
          if (row.type === 'tool_use') return row.toolUseId === msg.toolUseId && !!row.permissionRequestId
          if (row.type !== 'tool_result' || row.toolUseId !== msg.toolUseId) return false
          if (!msg.messageUuid) return !row.sourceToolAssistantUUID || index >= (session.streamAttemptStartIndex ?? 0)
          return row.sourceToolAssistantUUID === msg.messageUuid || (!!existing && !row.sourceToolAssistantUUID)
        })) break
        // The server keeps a stopped-turn fence until it attributes a replay
        // (or a pure local command's first output) to the replacement turn.
        // Mirror that boundary instead of clearing the SubAgent stop latch on
        // the optimistic send, which may still be rejected or remain pending.
        if (session.stopAllSubagentsRequested) {
          update(() => ({ stopAllSubagentsRequested: false }))
        }
        const pendingText = `${session.streamingText}${consumePendingDelta(sessionId)}`
        const startsNewMessage = msg.blockType !== 'text' || session.streamingMessageUuid !== msg.messageUuid
        if (startsNewMessage && (pendingText || session.streamingMessageUuid)) {
          update((s) => ({
            messages: appendAssistantTextMessage(s.messages, pendingText, Date.now(), undefined, s.streamingMessageUuid),
            ...EMPTY_TEXT_STREAM,
          }))
        }
        if (msg.blockType === 'text') {
          update(() => ({
            streamingText: startsNewMessage ? '' : pendingText,
            streamingMessageUuid: msg.messageUuid,
            chatState: 'streaming',
            activeThinkingId: null,
            apiRetry: null,
            streamingFallback: null,
          }))
        } else if (msg.blockType === 'tool_use') {
          const toolUseId = msg.toolUseId ?? null
          const toolName = msg.toolName ?? 'unknown'
          const transcriptMessageId = msg.messageUuid ?? existing?.transcriptMessageId
          const key = toolStreamKey(toolUseId ?? '', transcriptMessageId)
          clearPendingToolInputDelta(sessionId, key)
          rememberPendingToolParentUseId(sessionId, key, msg.parentToolUseId)
          const inputBeforeStream = existing?.isPending ? existing.inputBeforeStream : existing?.input
          update((s) => ({
            ...(toolUseId
              ? {
                  messages: upsertToolUseMessage(s.messages, existing, {
                    id: existing?.id ?? nextId(),
                    type: 'tool_use',
                    toolName,
                    toolUseId,
                    transcriptMessageId,
                    originalToolUseId: msg.originalToolUseId ?? existing?.originalToolUseId,
                    input: inputBeforeStream ?? {},
                    inputBeforeStream,
                    timestamp: existing?.timestamp ?? Date.now(),
                    parentToolUseId: msg.parentToolUseId ?? existing?.parentToolUseId,
                    isPending: true,
                    partialInput: existing && existing.isPending === undefined ? undefined : '',
                  }),
                }
              : {}),
            activeToolUseId: toolUseId,
            activeToolMessageUuid: transcriptMessageId,
            activeToolName: toolName,
            liveGeneration: undefined,
            streamingToolInput: '',
            chatState: 'tool_executing',
            activeThinkingId: null,
            apiRetry: null,
            streamingFallback: null,
          }))
        }
        ensureElapsedTimer()
        break
      }

      case 'api_retry': {
        const attempt = Math.max(1, Math.trunc(msg.attempt))
        const maxRetries = Math.max(attempt, Math.trunc(msg.maxRetries))
        const retryDelayMs = Math.max(0, Math.trunc(msg.retryDelayMs))
        update((session) => ({
          apiRetry: {
            attempt,
            maxRetries,
            retryDelayMs,
            errorStatus: msg.errorStatus ?? null,
            errorType: msg.errorType,
            errorMessage: msg.errorMessage,
            requestId: msg.requestId,
            receivedAt: Date.now(),
          },
          ...EMPTY_GENERATION,
          chatState: session.chatState === 'idle' ? 'thinking' : session.chatState,
          activeThinkingId: null,
          statusVerb: '',
        }))
        ensureElapsedTimer()
        useTabStore.getState().updateTabStatus(sessionId, 'running')
        break
      }

      case 'streaming_fallback': {
        if (msg.cause === 'stream_retry') {
          const taskBarBeforeAttempt = taskBarBeforeAttemptBySession.get(sessionId)
          consumePendingDelta(sessionId)
          clearPendingToolInputDelta(sessionId)
          clearPendingTaskToolUseIds(sessionId)
          clearPendingToolParentUseIds(sessionId)
          update((session) => {
            const startIndex = Math.max(
              0,
              Math.min(
                session.streamAttemptStartIndex ?? session.messages.length,
                session.messages.length,
              ),
            )
            const resolved = resolvedToolKeys(session.messages)
            const messages = [
              ...session.messages.slice(0, startIndex),
              ...session.messages.slice(startIndex).filter((message) =>
                message.type !== 'assistant_text' &&
                message.type !== 'thinking' &&
                !(message.type === 'tool_use' && (
                  message.isPending ||
                  // The retry re-sends the whole request, so none of the
                  // attempt's own calls ran, even one the server already
                  // completed at its block stop. Only the root request is
                  // retried here; a sub-agent's call may still be running.
                  (!message.parentToolUseId && !resolved.has(toolStreamKey(message.toolUseId, message.transcriptMessageId)))
                ))),
            ]
            return {
              messages,
              ...EMPTY_TEXT_STREAM,
              ...EMPTY_TOOL_STREAM,
              activeThinkingId: null,
              streamingResponseChars:
                session.streamAttemptStartResponseChars ?? session.streamingResponseChars,
              streamAttemptStartIndex: undefined,
              streamAttemptStartResponseChars: undefined,
              streamingFallback: null,
              ...EMPTY_GENERATION,
              apiRetry: null,
              chatState: 'thinking',
              statusVerb: '',
            }
          })
          if (taskBarBeforeAttempt) useCLITaskStore.getState().restoreTasks(taskBarBeforeAttempt)
          ensureElapsedTimer()
          useTabStore.getState().updateTabStatus(sessionId, 'running')
          break
        }

        // 进入非流式降级阶段：旧的重试横幅（针对失败的流式请求）已过时，
        // 清掉换成降级提示；后续非流式重试到来的 api_retry 会重新接管显示。
        update((session) => ({
          streamingFallback: {
            cause: msg.cause,
            receivedAt: Date.now(),
          },
          ...EMPTY_GENERATION,
          apiRetry: null,
          chatState: session.chatState === 'idle' ? 'thinking' : session.chatState,
          activeThinkingId: null,
          statusVerb: '',
        }))
        ensureElapsedTimer()
        useTabStore.getState().updateTabStatus(sessionId, 'running')
        break
      }

      case 'content_delta':
        let receivedLiveDelta = false
        if (msg.toolUseId && msg.messageUuid && msg.toolInput === undefined && msg.text === undefined) {
          const session = get().sessions[sessionId]
          if (!session || usesNativeAgent(session)) break
          const call = findToolUseMessage(session, msg.toolUseId)
          if (call?.isPending === false && !call.status && !toolIssuerUuid(call)) {
            consumePendingToolParentUseId(sessionId, toolStreamKey(msg.toolUseId))
            rememberPendingToolParentUseId(sessionId, toolStreamKey(msg.toolUseId, msg.messageUuid), call.parentToolUseId)
            update(s => ({
              messages: upsertToolUseMessage(s.messages, call, { ...call, transcriptMessageId: msg.messageUuid }),
            }))
          }
          break
        }
        if (msg.text !== undefined) {
          const session = get().sessions[sessionId]
          if (!session) break
          const sample = session.liveGeneration
          if (msg.text && sample && sample.firstAt === undefined) {
            update(current => ({ liveGeneration: firstOutputSample(current) }))
          }
          receivedLiveDelta = true
          appendPendingDelta(sessionId, msg.text)
          if (!flushTimerBySession.has(sessionId)) {
            const timer = setTimeout(() => {
              const text = pendingDeltaBySession.get(sessionId) ?? ''
              pendingDeltaBySession.delete(sessionId)
              flushTimerBySession.delete(sessionId)
              update((s) => ({
                streamingText: s.streamingText + text,
                streamingResponseChars: s.streamingResponseChars + text.length,
              }))
            }, 50)
            flushTimerBySession.set(sessionId, timer)
          }
        }
        if (msg.toolInput) {
          const session = get().sessions[sessionId]
          if (!session) break
          const legacy = msg.toolUseId === undefined
          const toolUseId = legacy ? legacyToolTarget(sessionId, session) : msg.toolUseId
          if (toolUseId === undefined || (!legacy && (!toolUseId || !session.activeToolUseId))) break
          const call = toolUseId ? findToolUseMessage(session, toolUseId, msg.messageUuid) : undefined
          if (toolUseId && !call?.isPending) break
          const key = toolStreamKey(toolUseId, call?.transcriptMessageId)
          receivedLiveDelta = true
          let deltas = pendingToolInputDeltaBySession.get(sessionId)
          if (!deltas) {
            deltas = new Map()
            pendingToolInputDeltaBySession.set(sessionId, deltas)
            const timer = setTimeout(() => {
              const buffered = pendingToolInputDeltaBySession.get(sessionId)
              clearPendingToolInputDelta(sessionId)
              if (buffered) update(s => flushToolInput(s, buffered))
            }, 50)
            toolInputFlushTimerBySession.set(sessionId, timer)
          }
          deltas.set(key, (deltas.get(key) ?? '') + msg.toolInput)
        }
        if (receivedLiveDelta && get().sessions[sessionId]?.chatState !== 'idle') ensureElapsedTimer()
        break

      case 'thinking': {
        // 重放/空块都不该冒出一个新的「已思考」气泡，也不该把会话拖回 thinking 态
        // 或者启动计时器 —— 那正是"打开一个早就结束的会话，它自己开始输出"的观感。
        let skippedThinkingBlock = false
        update((s) => {
          const pendingText = `${s.streamingText}${consumePendingDelta(sessionId)}`
          const base = pendingText.trim()
            ? appendAssistantTextMessage(s.messages, pendingText, Date.now(), undefined, s.streamingMessageUuid)
            : s.messages
          const lastIndex = findStreamMergeTargetIndex(base)
          const last = lastIndex >= 0 ? base[lastIndex] : undefined
          // 服务端两个 thinking 发射点都做了非空过滤，但 `&& delta.thinking` 是真值
          // 判断，纯空白仍能漏过来，落到下面就是一个点开什么都没有的空壳气泡。
          // 只挡整块空白和会新开气泡的空白；正在流式的思考里，单独的空格/换行
          // 增量是正文的一部分，丢掉它会让实时内容和 transcript 对不上（#1476）。
          if (!msg.text.trim() && (msg.complete === true || last?.type !== 'thinking')) {
            skippedThinkingBlock = true
            return { messages: base, ...EMPTY_TEXT_STREAM }
          }
          // 真正的重放源已在服务端按 uuid 挡掉（conversationService.isReplayedSdkMessage）。
          // 这里再兜一道：thinking 没有 transcriptMessageId 之类的身份，任何漏网的
          // 重放都只能靠"整块内容与已有 thinking 逐字相同"来认。流式 delta 是碎片，
          // 不会命中；命中的必然是被整块重发的同一段思考。
          if (base.some((message) => message.type === 'thinking' && message.content === msg.text)) {
            skippedThinkingBlock = true
            return { messages: base, ...EMPTY_TEXT_STREAM }
          }
          if (last && last.type === 'thinking') {
            const updated = [...base]
            updated[lastIndex] = {
              ...last,
              content: joinThinkingContent(last.content, msg.text, msg.complete === true),
            }
            return {
              messages: updated,
              chatState: 'thinking',
              activeThinkingId: last.id,
              liveGeneration: firstOutputSample(s),
              ...EMPTY_TEXT_STREAM,
              streamingResponseChars: s.streamingResponseChars + msg.text.length,
            }
          }
          const id = nextId()
          return {
            messages: [...base, { id, type: 'thinking', content: msg.text, timestamp: Date.now() }],
            chatState: 'thinking',
            activeThinkingId: id,
            liveGeneration: firstOutputSample(s),
            ...EMPTY_TEXT_STREAM,
            streamingResponseChars: s.streamingResponseChars + msg.text.length,
          }
        })
        if (!skippedThinkingBlock) ensureElapsedTimer()
        break
      }

      case 'tool_use_complete': {
        const session = get().sessions[sessionId]
        if (!session) break
        const toolUseId = msg.toolUseId || legacyToolTarget(sessionId, session) || ''
        let existing = toolUseId ? findToolUseMessage(session, toolUseId, msg.messageUuid) : undefined
        if (existing === null) break
        if (!existing && toolUseId && msg.messageUuid) {
          // A deferred input can be the first frame with a transcript UUID.
          const preview = findToolUseMessage(session, toolUseId)
          if (preview?.isPending && !toolIssuerUuid(preview)) existing = preview
        }
        const toolName = msg.toolName || existing?.toolName || 'unknown'
        const transcriptMessageId = msg.messageUuid ?? existing?.transcriptMessageId
        const previewUuid = existing ? existing.transcriptMessageId : msg.messageUuid
        const key = toolStreamKey(toolUseId, previewUuid)
        clearPendingToolInputDelta(sessionId, key)
        const pendingParent = consumePendingToolParentUseId(sessionId, key)
        const parentToolUseId = msg.parentToolUseId ?? existing?.parentToolUseId ?? pendingParent
        rememberPendingToolParentUseId(sessionId, toolStreamKey(toolUseId, transcriptMessageId), parentToolUseId)
        update((s) => {
          // 流式路径上，工具块的 content_start 已经把待定正文冲刷成一条消息了
          // （见 case 'content_start' 里 blockType !== 'text' 的分支）。但整块兜底
          // 路径只发 tool_use_complete、不发 content_start —— 不在这里补一次冲刷，
          // 工具调用前后的两段正文就会跨消息粘成一条。
          const pendingText = `${s.streamingText}${consumePendingDelta(sessionId)}`
          const base = pendingText.trim()
            ? appendAssistantTextMessage(s.messages, pendingText, Date.now(), undefined, s.streamingMessageUuid)
            : s.messages
          return {
            messages: upsertToolUseMessage(base, existing, {
              id: existing?.id ?? nextId(),
              type: 'tool_use',
              toolName,
              toolUseId,
              transcriptMessageId,
              originalToolUseId: msg.originalToolUseId ?? existing?.originalToolUseId,
              input: msg.input,
              timestamp: existing?.timestamp ?? Date.now(),
              parentToolUseId,
              isPending: false,
            }),
            ...EMPTY_TEXT_STREAM,
            ...activeToolAfter(s, toolUseId, previewUuid),
            activeThinkingId: null,
            liveGeneration: undefined,
          }
        })
        if (!parentToolUseId && toolName === 'TodoWrite' && Array.isArray((msg.input as any)?.todos)) {
          rememberTaskBarBeforeAttempt(sessionId)
          useCLITaskStore.getState().setTasksFromTodos((msg.input as any).todos, sessionId)
        } else if (!parentToolUseId && TASK_TOOL_NAMES.has(toolName)) {
          if (toolUseId) addPendingTaskToolUseId(sessionId, toolUseId)
        }
        break
      }

      case 'tool_result': {
        const session = get().sessions[sessionId]
        if (!session) break
        const call = findToolUseMessage(session, msg.toolUseId, msg.sourceToolAssistantUUID, 'result')
        if (call === null || (!call && msg.sourceToolAssistantUUID &&
            session.messages.some(row => row.type === 'tool_use' && row.toolUseId === msg.toolUseId))) break
        const key = toolStreamKey(msg.toolUseId, call?.transcriptMessageId)
        clearPendingToolInputDelta(sessionId, key)
        const scheduledResult = parseScheduledTaskResult(call?.toolName ?? '', msg.content, msg.isError)
        if (scheduledResult?.kind === 'scheduled_task') {
          // Tool results belong to the transcript. Even a matching revision
          // can predate a one-time claim, so refresh from the current host.
          void useTaskStore.getState().fetchTasks()
        }
        const now = Date.now()
        const pendingParentToolUseId = consumePendingToolParentUseId(sessionId, key)
        const parentToolUseId = msg.parentToolUseId ?? call?.parentToolUseId ?? pendingParentToolUseId
        update((s) => {
          const settled = call && (call.isPending || call.partialInput !== undefined)
            ? upsertToolUseMessage(s.messages, call, {
                ...call,
                input: call.inputBeforeStream ?? {},
                isPending: false,
                partialInput: undefined,
                inputBeforeStream: undefined,
              })
            : s.messages
          let messages: UIMessage[] = [...settled, {
            id: nextId(), type: 'tool_result', toolUseId: msg.toolUseId,
            sourceToolAssistantUUID: msg.sourceToolAssistantUUID ?? call?.transcriptMessageId,
            originalToolUseId: msg.originalToolUseId,
            content: msg.content, isError: msg.isError, timestamp: now, parentToolUseId,
          }]
          let backgroundAgentTasks = s.backgroundAgentTasks ?? {}
          const stoppedTask = msg.isError
            ? null
            : getStoppedBackgroundTaskFromToolResult(call, msg.content)
          if (stoppedTask) {
            backgroundAgentTasks = upsertBackgroundAgentTask(backgroundAgentTasks, stoppedTask, now)
            const task = backgroundAgentTasks[stoppedTask.taskId]
            if (task) {
              messages = upsertBackgroundTaskMessage(messages, task, now)
            }
          }
          return {
            messages,
            ...activeToolAfter(s, msg.toolUseId, call?.transcriptMessageId),
            ...(stoppedTask
              ? {
                  backgroundAgentTasks,
                }
              : {}),
            chatState: parentToolUseId
              ? s.chatState
              : hasPendingPermissionRequests(s)
                ? 'permission_pending'
                : 'thinking',
            ...(!parentToolUseId && !hasPendingPermissionRequests(s) && {
              liveGeneration: { startedAt: now, initialChars: s.streamingResponseChars },
            }),
            activeThinkingId: parentToolUseId ? s.activeThinkingId : null,
          }
        })
        if (consumePendingTaskToolUseId(sessionId, msg.toolUseId)) {
          useCLITaskStore.getState().refreshTasks(sessionId)
        }
        break
      }

      case 'permission_request': {
        const session = get().sessions[sessionId]
        const current = getPendingPermission(session, msg.requestId)
        const offer = getRuntimeApproval(session, msg.requestId)
        const runtime = !!offer || isRuntimePermission(msg)
        const instance = permissionInstanceKey(msg)
        const retired = instance && session?.retiredPermissionInstances?.includes(instance)
        if ((current?.requestInstanceId && !msg.requestInstanceId) || (runtime && retired)) break
        // A first tagged refresh of a legacy request retains its in-flight decision.
        const replaced = current?.requestInstanceId && msg.requestInstanceId && current.requestInstanceId !== msg.requestInstanceId
        const previous = replaced ? undefined : current
        const invalidAgent = msg.agentId !== undefined &&
          (typeof msg.agentId !== 'string' || !msg.agentId.trim() || msg.agentId !== msg.agentId.trim())
        const sourceConflict = previous?.sourceConflict || invalidAgent ||
          (previous && (previous.toolName !== msg.toolName ||
            (previous.agentId && msg.agentId && previous.agentId !== msg.agentId) ||
            (previous.toolUseId && msg.toolUseId && previous.toolUseId !== msg.toolUseId)))
        const agentId = sourceConflict ? undefined : msg.agentId ?? previous?.agentId
        const displayName = typeof msg.displayName === 'string' ? msg.displayName.trim() : previous?.displayName
        const actor = permissionSource({ requestId: msg.requestId, agentId, displayName })
        if (!quietInboxNotification(sessionId, permissionDecision(msg))) {
          void notifyDesktop({
            dedupeKey: msg.requestInstanceId
              ? JSON.stringify(['permission', sessionId, msg.requestId, msg.requestInstanceId])
              : `permission:${msg.requestId}`,
            approval: {
              permissionType: 'tool',
              requestId: msg.requestId,
              requestInstanceId: msg.requestInstanceId,
            },
            cooldownScope: 'permission-prompt',
            requestAttention: true,
            title: t('notification.approvalRequired'),
            body: actor && msg.toolName
              ? t('notification.agentTool', { actor, tool: msg.toolName })
              : msg.toolName
              ? t('notification.tool', { tool: msg.toolName })
              : t('notification.toolPending'),
            target: { type: 'session', sessionId },
          })
        }
        // SDK reminders follow the inbox host. Replaying one must never replace the live card.
        if (retired) break
        const rejectedPlan = !msg.submitting && !sourceConflict && msg.toolName === 'ExitPlanMode' &&
          previous?.toolName === msg.toolName && previous.requestInstanceId === msg.requestInstanceId &&
          previous.toolUseId === msg.toolUseId && previous.ownerSubmission !== 'uncertain' &&
          (previous.ownerSubmission === 'remote'
            ? !!msg.rejectedInputAttemptIds?.length
            : previous.inputAttemptId && msg.rejectedInputAttemptIds?.includes(previous.inputAttemptId))
        if (rejectedPlan) restoreRejectedRuntimeSelection(sessionId, previous?.runtimeEcho)
        const candidate = !previous && msg.toolName === 'AskUserQuestion' && msg.toolUseId && session
          ? findToolUseMessage(session, msg.toolUseId)
          : undefined
        const questionCall = candidate && candidate.toolName === msg.toolName &&
          !session?.messages.some(row => row.type === 'tool_result' && row.toolUseId === msg.toolUseId)
          ? candidate : undefined
        if (questionCall) clearPendingToolInputDelta(sessionId, toolStreamKey(questionCall.toolUseId, questionCall.transcriptMessageId))
        update((s) => {
          const sameQuestion = msg.toolName === 'AskUserQuestion' && previous?.toolName === msg.toolName &&
            (!msg.toolUseId || previous.toolUseId === msg.toolUseId)
          // An owner-reported submission supersedes any earlier preparation failure.
          const attemptId = sameQuestion ? previous.attachmentAttemptId : undefined
          const tracksUploads = msg.rejectedAttachmentAttemptId !== undefined || attemptId !== undefined
          const rejectedImage = !msg.submitting && typeof attemptId === 'string' && msg.rejectedAttachmentAttemptId === attemptId
          const activeAttempt = msg.submitting || rejectedImage ? null : attemptId ?? null
          const pendingPermission: PendingPermission = {
            // A peer's numbered refusal will not update this card. Publish its
            // ready state on receipt instead of relying on a later broadcast.
            ...(s.inputAttemptIds && { submitting: false }),
            ...previous,
            attachmentAttemptId: tracksUploads ? activeAttempt : undefined,
            ...(rejectedPlan || rejectedImage ? {
              submitting: false, inputAttemptId: undefined, ownerSubmission: undefined, runtimeEcho: undefined,
              approvalError: rejectedImage ? 'permission.attachmentFailed' : undefined,
            } : (msg.submitting || previous?.submitting) && {
              submitting: true, approvalError: 'permission.outcomeUnknown',
              ...(s.inputAttemptIds && msg.submitting && !previous?.submitting && msg.toolName === 'ExitPlanMode' &&
                { ownerSubmission: 'remote' as const }),
            }),
            requestId: msg.requestId,
            ...(msg.requestInstanceId !== undefined && { requestInstanceId: msg.requestInstanceId }),
            ...(runtime && { runtimeApproval: offer ?? null }),
            ...((runtime || msg.allowAlwaysLabel !== undefined) && { allowAlwaysLabel: msg.allowAlwaysLabel }),
            ...(msg.parentToolUseId && { parentToolUseId: msg.parentToolUseId }),
            toolName: msg.toolName,
            toolUseId: runtime ? msg.toolUseId : msg.toolUseId ?? previous?.toolUseId,
            input: msg.input,
            description: msg.description,
            ...(msg.autoAnswerDeadline !== undefined ? { autoAnswerDeadline: msg.autoAnswerDeadline } : {}),
            ...(displayName && { displayName }),
            ...(agentId && { agentId }),
            ...(sourceConflict && {
              ...previous, agentId: undefined, sourceConflict: true, submitting: true,
              approvalError: 'permission.outcomeUnknown', autoAnswerDeadline: null, attachmentAttemptId: undefined,
            }),
          }
          const pendingPermissions = {
            ...getPendingPermissionRecord(s),
            [msg.requestId]: pendingPermission,
          }
          return {
            pendingPermission,
            pendingPermissions,
            // Each runtime offer belongs to one card, even if its ID is reused.
            ...(offer && offer === current?.runtimeApproval && filterRuntimeApprovals(s, item => item !== offer)),
            ...(replaced && current && retirePermissionInstances(s, [current])),
            ...(questionCall && activeToolAfter(s, questionCall.toolUseId, questionCall.transcriptMessageId)),
            chatState: 'permission_pending',
            liveGeneration: undefined,
            activeThinkingId: null,
            apiRetry: null,
            streamingFallback: null,
            messages: projectPermission(s.messages, pendingPermission, !!previous, questionCall),
          }
        })
        break
      }

      case 'computer_use_permission_request':
        notifyDesktop({
          dedupeKey: `computer-use-permission:${msg.requestId}`,
          approval: { permissionType: 'computer_use', requestId: msg.requestId },
          cooldownScope: 'permission-prompt',
          requestAttention: true,
          title: t('notification.approvalRequired'),
          body: msg.request.reason || t('notification.computerUse'),
          target: { type: 'session', sessionId },
        })
        update((session) => {
          const pendingComputerUsePermissions = getPendingComputerUsePermissionRecord(session)
          const previous = pendingComputerUsePermissions[msg.requestId]
          pendingComputerUsePermissions[msg.requestId] = {
            ...previous,
            ...(previous?.submitting && { approvalError: 'permission.outcomeUnknown' }),
            requestId: msg.requestId,
            request: msg.request,
          }
          return {
            pendingComputerUsePermission: getCurrentComputerUsePermission(
              pendingComputerUsePermissions,
              session.pendingComputerUsePermission,
            ),
            pendingComputerUsePermissions,
            chatState: 'permission_pending',
            liveGeneration: undefined,
            activeThinkingId: null,
            apiRetry: null,
            streamingFallback: null,
          }
        })
        break

      case 'permission_resolved':
        update((session) => {
          if (msg.permissionType === 'computer_use') {
            const pendingComputerUsePermissions = getPendingComputerUsePermissionRecord(session)
            if (!pendingComputerUsePermissions[msg.requestId]) return {}
            delete pendingComputerUsePermissions[msg.requestId]
            const remainingPermissions = Object.values(pendingComputerUsePermissions)

            return {
              pendingComputerUsePermissions,
              pendingComputerUsePermission: getCurrentComputerUsePermission(
                pendingComputerUsePermissions,
                session.pendingComputerUsePermission,
              ),
              chatState: getChatStateAfterPermissionResolution(
                session,
                Object.keys(getPendingPermissionRecord(session)).length > 0 ||
                  remainingPermissions.length > 0,
                msg.allowed,
              ),
            }
          }

          const pendingPermissions = getPendingPermissionRecord(session)
          const pending = pendingPermissions[msg.requestId]
          // Legacy owner cancellations have neither a decision nor an instance.
          if ((msg.allowed !== undefined || msg.requestInstanceId !== undefined) &&
              msg.requestInstanceId !== pending?.requestInstanceId) return {}
          if (!pending) return retireRuntimeApprovals(session, item => item.requestId === msg.requestId)
          delete pendingPermissions[msg.requestId]
          const remainingPermissions = Object.values(pendingPermissions)
          return {
            ...filterRuntimeApprovals(session, item => item.requestId !== msg.requestId),
            ...retirePermissionInstances(session, [pending]),
            pendingPermissions,
            pendingPermission: remainingPermissions[remainingPermissions.length - 1] ?? null,
            chatState: getChatStateAfterPermissionResolution(
              session,
              remainingPermissions.length > 0 ||
                Object.keys(getPendingComputerUsePermissionRecord(session)).length > 0,
              msg.allowed,
            ),
          }
        })
        break

      case 'permission_requests_snapshot':
        if (typeof msg.turnActive !== 'boolean' ||
          [msg.toolRequestIds, msg.computerUseRequestIds].some(ids => ids !== undefined &&
            (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id)))) break
        update((session) => {
          const toolRequestIds = msg.toolRequestIds === undefined ? undefined : new Set(msg.toolRequestIds)
          const pendingPermissions = getPendingPermissionRecord(session)
          const retired: Array<PendingPermission | RuntimeOffer> = []
          if (toolRequestIds) {
            for (const offer of Object.values(session.runtimeApprovals ?? {})) {
              if (!toolRequestIds.has(offer.requestId) && !pendingPermissions[offer.requestId]) retired.push(offer)
            }
            for (const request of Object.values(pendingPermissions)) {
              if (toolRequestIds.has(request.requestId)) continue
              retired.push(request)
              delete pendingPermissions[request.requestId]
            }
          }
          const computerUseRequestIds = msg.computerUseRequestIds === undefined ? undefined : new Set(msg.computerUseRequestIds)
          const pendingComputerUsePermissions = Object.fromEntries(
            Object.entries(getPendingComputerUsePermissionRecord(session))
              .filter(([requestId]) => computerUseRequestIds === undefined || computerUseRequestIds.has(requestId)),
          )
          const remainingPermissions = Object.values(pendingPermissions)
          const remainingComputerUsePermissions = Object.values(pendingComputerUsePermissions)
          const hasRemainingPermissions = remainingPermissions.length > 0 ||
            remainingComputerUsePermissions.length > 0

          return {
            connectionSnapshotReady: true,
            ...(toolRequestIds && filterRuntimeApprovals(session, item => toolRequestIds.has(item.requestId))),
            ...retirePermissionInstances(session, retired),
            pendingPermissions,
            pendingPermission: remainingPermissions[remainingPermissions.length - 1] ?? null,
            pendingComputerUsePermissions,
            pendingComputerUsePermission: getCurrentComputerUsePermission(
              pendingComputerUsePermissions,
              session.pendingComputerUsePermission,
            ),
            chatState: hasRemainingPermissions
              ? 'permission_pending'
              : !msg.turnActive
                ? 'idle'
                : session.chatState === 'idle' || session.chatState === 'permission_pending'
                  ? 'thinking'
                  : session.chatState,
          }
        })
        break

      case 'message_complete': {
        const session = get().sessions[sessionId]
        if (!session) break
        // The server announces "thinking" before it resolves references. A
        // duplicate completion in that gap cannot retire the new prompt. Ask
        // for the authoritative state if no replay or model activity arrived.
        const unconfirmed = session.pendingQueuedMessageId && session.chatState === 'thinking' &&
          !session.pendingRuntimeOutput && session.liveGeneration?.firstAt === undefined
        if (unconfirmed && !session.pendingStop) {
          if (session.connectionState === 'connected' && !session.awaitingReconnectSync) {
            sendConnectedFrame(sessionId, { type: 'sync_state' })
          }
          break
        }
        // Legacy native servers finish with message_complete alone. A server
        // that acknowledged the id still owes us its durable outcome.
        const legacyDelivery = session.nativeDelivery?.state === 'pending'
        if (legacyDelivery) stopDeliveryCheck(sessionId)
        if (consumeAllPendingTaskToolUseIds(sessionId)) {
          const cliTaskStore = useCLITaskStore.getState()
          if (cliTaskStore.sessionId === sessionId) {
            void cliTaskStore.refreshTasks(sessionId)
          }
        }
        const completedAt = Date.now()
        const wasAgentRunning = session.chatState !== 'idle'
        const wasScheduledTaskTurn = validScheduledTaskTrigger(msg.scheduledTask) || isScheduledTaskTurn(session)
        const runtime = session.antigravity?.state === 'active'
        const measured = runtime
          ? session.pendingRuntimeOutput !== undefined
          : msg.usageScope !== 'unavailable' && msg.usage.output_tokens > 0
        const output = runtime ? session.pendingRuntimeOutput?.tokens : msg.usage.output_tokens
        const pendingText = consumePendingDelta(sessionId)
        const estimatedChars = runtime && session.pendingRuntimeOutput?.estimate && session.runtimeStartChars !== undefined
          ? session.streamingResponseChars - session.runtimeStartChars + pendingText.length : 0
        const lastGeneration = wasAgentRunning && measured
          ? completedGeneration(session.lastGeneration, msg.timing, output, estimatedChars)
          : session.lastGeneration
        const text = `${session.streamingText}${pendingText}`
        let completionMessages = session.messages
        if (text.trim()) {
          completionMessages = appendAssistantTextMessage(session.messages, text, completedAt, undefined, session.streamingMessageUuid)
          update(() => ({
            messages: completionMessages,
            ...EMPTY_TEXT_STREAM,
          }))
        } else if (session.streamingMessageUuid) {
          update(() => EMPTY_TEXT_STREAM)
        } else if (text !== session.streamingText) {
          update(() => ({ streamingText: text }))
        }
        const appendedCompletionMessage = completionMessages !== session.messages
        const finalMessages = markPendingToolUseMessagesStopped(completionMessages)
        clearPendingToolInputDelta(sessionId)
        const hasRunningBackgroundAgents = hasRunningBackgroundTasks(session.backgroundAgentTasks)
        if (session.elapsedTimer) clearInterval(session.elapsedTimer)
        update((current) => ({
          messages: finalMessages,
          ...EMPTY_TOOL_STREAM,
          // A different window can finish while our attachments are still
          // being prepared. Its completion cannot settle our tagged input.
          pendingCliInputs: getPhoneWorkspace() ? current.pendingCliInputs : current.pendingCliInputs?.filter(input => input.messageUuid),
          scheduledTaskTurn: false,
          ...recoverRuntimeInputs(current, finalMessages),
          pendingQueuedMessageId: preparingCliHead(current)?.id,
          lastGeneration,
          ...EMPTY_GENERATION,
          stopTurnId: null,
          ...(msg.usageScope === 'unavailable' ? {} : { tokenUsage: msg.usage }),
          nativeStopPending: false,
          ...(legacyDelivery && session.nativeDelivery && {
            nativeDelivery: { messageUuid: session.nativeDelivery.messageUuid, state: 'completed' as const },
          }),
          fastModeStatus: msg.fastModeStatus,
          activeThinkingId: null,
          ...pendingSubmissions(current, 'completion'),
          ...retireRuntimeApprovals(current),
          elapsedTimer: null,
          apiRetry: null,
          streamingFallback: null,
          replaceHistoryOnCompletion: false,
          backgroundContinueNoticeId: undefined,
          historyMutationEpoch: (current.historyMutationEpoch ?? 0) + 1,
        }))
        if (session.pendingStop) {
          useWorkspaceChatContextStore.getState().failReviewTurn(sessionId, session.pendingCliInputs)
        } else if (wasAgentRunning) {
          // The receipt observer records errors when they arrive. A replay may
          // update an earlier bubble, leaving the previous batch's error last.
          useWorkspaceChatContextStore.getState().completeReviewTurn(sessionId)
        }
        useTabStore.getState().updateTabStatus(sessionId, hasRunningBackgroundAgents ? 'running' : 'idle')
        const notification = wasAgentRunning && appendedCompletionMessage && !wasScheduledTaskTurn
          ? buildAgentCompletionNotification(sessionId, finalMessages, text)
          : null
        if (notification && !quietInboxNotification(sessionId)) {
          void notifyDesktop({
            dedupeKey: notification.dedupeKey,
            cooldownScope: 'agent-completion',
            title: notification.title,
            body: notification.body,
            target: { type: 'session', sessionId },
          })
        }
        reconcileCompletedTranscriptHistory(
          get,
          sessionId,
          session.replaceHistoryOnCompletion === true,
        )
        const current = get().sessions[sessionId]
        if (current && hasPendingPermissionRequests(current)) {
          sendConnectedFrame(sessionId, { type: 'sync_state' })
          break
        }
        const head = current?.queuedUserMessages?.[0]
        if (preparingCliHead(session) || (getPhoneWorkspace() && session.pendingCliInputs?.length)) break
        if (!head || head.id !== session.queuedUserMessages?.[0]?.id || head.delivery || head.paused || head.recoveredFromRewind) break
        if (current.queuedEdit?.id === head.id || session.queuedEdit?.id === head.id) {
          // Saving or cancelling later must not send into a different turn.
          update(state => ({
            queuedUserMessages: state.queuedUserMessages?.map(row => row.id === head.id ? { ...row, paused: true } : row),
          }))
          break
        }
        if (wasAgentRunning && current.chatState === 'idle' && !current.isPreparingTurn &&
            !session.pendingStop && !hasPendingPermissionRequests(session)) {
          get().sendQueuedUserMessage(sessionId, head.id)
        }
        break
      }

      case 'user_message_replay': {
        const session = get().sessions[sessionId]
        const delivery = session?.nativeDelivery
        const receipt = msg.guideId ?? msg.attachmentRequestId
        if (!receipt && msg.messageUuid && !settleFirstDraft(sessionId, msg.messageUuid)) break
        // A duplicate CLI acknowledgement must not flush a later reply.
        if (session && msg.messageUuid && !msg.guideId && !msg.attachmentRequestId &&
            session.messages.some(row => row.type === 'user_text' && row.transcriptMessageId === msg.messageUuid)) break
        if (session && msg.messageUuid && usesNativeAgent(session)) {
          if (delivery?.messageUuid === msg.messageUuid && delivery.state === 'not_sent') break
          if (session.messages.some(row => row.id === msg.messageUuid && row.type === 'user_text')) {
            update(current => ({
              messages: current.messages.map(row => row.type === 'user_text' && row.id === msg.messageUuid
                ? { ...row, awaitingReplay: false, transcriptMessageId: msg.messageUuid }
                : row),
            }))
            break
          }
        }
        update((session) => {
          const ownInput = !receipt && msg.messageUuid
            ? session.pendingCliInputs?.find(input => input.messageUuid === msg.messageUuid) : undefined
          const replayRow = !receipt && !ownInput && msg.messageUuid
            ? session.messages.find(row => row.type === 'user_text' && (row.awaitingReplay || row.optimisticQueued) &&
                expectedReplayIds.get(row) === msg.messageUuid)
            : undefined
          // Even after the refused bubble was removed, its exact SDK receipt
          // must not claim a newer same-text prompt or its expertise.
          const rejected = !receipt && !ownInput && !replayRow && msg.messageUuid
            ? session.queuedUserMessages?.find(item => queuedReplayId(item) === msg.messageUuid)
            : undefined
          const interruptedId = rejected && phoneInputIds.get(rejected)
          const inputId = ownInput?.id ?? replayRow?.id ?? interruptedId ?? rejected?.id
          const recovered = receipt && session.queuedUserMessages?.find(item =>
            item.id === receipt && item.delivery === 'uncertain' && !item.interruptedCli && !item.firstSend)
          const pendingText = inputId ? '' : `${session.streamingText}${consumePendingDelta(sessionId)}`
          // Another client's prompt reaches this one only as the CLI's attempt
          // and then this replay, so a notice shown for that attempt was wrong.
          const withoutNotice = session.backgroundContinueNoticeId
            ? session.messages.filter((message) => message.id !== session.backgroundContinueNoticeId)
            : session.messages
          const flushed = pendingText.trim()
            ? appendAssistantTextMessage(withoutNotice, pendingText, Date.now(), undefined, session.streamingMessageUuid)
            : withoutNotice
          const restored = recovered || (interruptedId && rejected)
          const baseMessages = restored
            ? appendReceivedQueueRow(flushed, restored, interruptedId ?? restored.id, msg.messageUuid) : flushed
          // A peer's text cannot identify an upload awaiting its own receipt.
          const otherTurn = session.pendingQueuedMessageId && (session.pendingRuntimeAttachment ||
            (msg.messageUuid && session.stopTurnId && msg.messageUuid !== session.stopTurnId))
          const awaitingImageId = msg.messageUuid && msg.messageUuid !== session.stopTurnId &&
            session.pendingCliInputs?.some(input => !input.messageUuid && input.attachments?.some(isInlineImageAttachment))
          const runtimeId = receipt && (recovered || session.pendingRuntimeAttachment?.id === receipt ||
            session.pendingRuntimeGuides?.some(item => item.id === receipt)) ? receipt : undefined
          const matchId = runtimeId ?? inputId ?? (receipt || otherTurn || awaitingImageId ? null : undefined)
          const messages = appendReplayedUserMessage(
            baseMessages, msg.content, Date.now(), msg.sessionReferences, msg.collaboration,
            msg.scheduledTask, msg.messageUuid, matchId, msg.expertise ?? rejected?.expertise,
            msg.promptCommand,
          )
          // Older servers can replay a phone prompt without a tagged status.
          // Retire only the local bubble that actually acquired this SDK ID.
          const legacyRow = matchId === undefined && msg.messageUuid && session.pendingCliInputs?.length && getPhoneWorkspace()
            ? messages.find(row => row.type === 'user_text' && !row.awaitingReplay && !row.optimisticQueued &&
                row.transcriptMessageId === msg.messageUuid)
            : undefined
          return {
            pendingBackgroundContinue: [],
            backgroundContinueNoticeId: undefined,
            messages,
            ...(confirmsQueuedTurn(session, msg, messages, inputId) && { pendingQueuedMessageId: undefined }),
            ...(!receipt && msg.messageUuid && confirmCliInputs(session, uuid => uuid === msg.messageUuid, legacyRow?.id)),
            ...(receipt && {
              pendingRuntimeGuides: session.pendingRuntimeGuides?.filter(item => item.id !== receipt),
              ...(recovered && confirmQueuedInputs(session, item => item === recovered, msg.messageUuid)),
              ...(session.pendingRuntimeAttachment?.id === receipt && { pendingRuntimeAttachment: undefined }),
            }),
            // A consumed human guide belongs to the existing scheduled turn;
            // only a new ordinary turn restores ordinary reply notifications.
            scheduledTaskTurn: validScheduledTaskTrigger(msg.scheduledTask) ||
              (session.scheduledTaskTurn === true && session.chatState !== 'idle'),
            ...(!inputId && EMPTY_TEXT_STREAM),
            activeThinkingId: null,
            replaceHistoryOnCompletion: false,
            stopAllSubagentsRequested: false,
            historyMutationEpoch: (session.historyMutationEpoch ?? 0) + 1,
            // Another client (phone, IM, a second window) started a turn: only
            // its own socket gets the thinking status, so drop the stale
            // prediction here rather than at the first streamed event.
            promptSuggestion: null,
          }
        })
        break
      }

      case 'error': {
        if (msg.runtimeRequestId !== undefined) {
          const session = get().sessions[sessionId]
          const waiting = session?.awaitingRuntime
          const selected = useSessionRuntimeStore.getState().selections[sessionId]
          if (waiting) {
            if (waiting.requestId !== msg.runtimeRequestId || waiting.owner !== connectionSignal() ||
                waiting.selection !== selected) break
          } else if (confirmedAccountRequest(session, selected) !== msg.runtimeRequestId) break
        }
        if (msg.permissionType === 'tool' && msg.requestId &&
            getPendingPermission(get().sessions[sessionId], msg.requestId)?.requestInstanceId !== msg.requestInstanceId) break
        if (msg.requestId && msg.permissionType && msg.approvalOutcome === 'rejected') {
          const session = get().sessions[sessionId]
          const request = msg.permissionType === 'tool'
            ? getPendingPermission(session, msg.requestId)
            : session && getPendingComputerUsePermissionRecord(session)[msg.requestId]
          if (request?.ownerSubmission === 'uncertain') break
          if (request?.ownerSubmission === 'remote') {
            wsManager.send(sessionId, { type: 'sync_state' })
            break
          }
          // Refusals are broadcast. Only plan validation can refuse multiple submissions together.
          if (request?.inputAttemptId !== msg.inputAttemptId &&
              !(request?.inputAttemptId && 'toolName' in request && request.toolName === 'ExitPlanMode' &&
                msg.rejectedInputAttemptIds?.includes(request.inputAttemptId))) break
        }
        if (msg.clientMessageId !== undefined) {
          const current = get().sessions[sessionId]
          if (current?.connectionState !== 'connected' || !isCliInputRefusal(msg)) break
          const interrupted = current.queuedUserMessages?.find(item => item.delivery === 'uncertain' && phoneInputIds.get(item) === msg.clientMessageId)
          const refused = current.pendingCliInputs?.find(input => input.id === msg.clientMessageId) ??
            (interrupted && { ...interrupted, messageUuid: queuedReplayId(interrupted), interruptedCli: undefined })
          if (!refused) break
          // A legacy replay can confirm the optimistic row without a tagged status.
          const row = current.messages.find(item => item.id === refused.id)
          if (row?.type === 'user_text' && (row.transcriptMessageId || !(row.awaitingReplay || row.optimisticQueued))) break
          const { messageUuid, ...draft } = refused
          const retry: QueuedUserMessage = {
            ...draft, delivery: 'rejected', cliRefusal: true,
            ...(ownsFirstDraft(sessionId, draft.id) && { firstSend: true }),
            ...(messageUuid && getPhoneWorkspace() && { interruptedCli: messageUuid }),
          }
          if ((interrupted || draft.recoveredFromRewind) && messageUuid) phoneInputIds.set(retry, msg.clientMessageId)
          if (messageUuid) expectedReplayIds.set(retry, messageUuid)
          const previous = row && previousCliReplayIds.get(row)
          if (messageUuid) previousCliReplayIds.set(retry, new Set(previous).add(messageUuid))
          else if (previous) previousCliReplayIds.set(retry, previous)
          update(session => {
            const messages = session.messages.filter(item => item.type !== 'user_text' || item.id !== draft.id)
            if (msg.code !== 'RUNTIME_BUSY') messages.push(errorRow(msg))
            const pendingCliInputs = session.pendingCliInputs?.filter(input => input !== refused)
            return {
              messages,
              ...(session.pendingQueuedMessageId === draft.id && { pendingQueuedMessageId: undefined }),
              pendingCliInputs,
              cliRefusalPendingIdle: msg.code !== 'RUNTIME_BUSY',
              queuedUserMessages: interrupted
                ? session.queuedUserMessages?.map(item => item === interrupted ? retry : item)
                : [retry, ...(session.queuedUserMessages ?? [])].sort((a, b) => a.createdAt - b.createdAt),
            }
          })
          // The server sends idle separately when this input owned the turn.
          break
        }
        const pending = get().sessions[sessionId]?.pendingStop
        if (pending && isStopError(msg)) {
          const message = msg.code === 'STOP_TARGET_CHANGED' ? t('chat.stopTargetChanged') : msg.message
          update(() => ({ pendingStop: undefined }))
          pending.finish(message)
          if (msg.code === 'STOP_TARGET_CHANGED') void useTeamPlanStore.getState().refresh(sessionId)
          if (pending.notifyOnFailure) useUIStore.getState().addToast({ type: 'error', message })
          break
        }
        if (msg.code === 'RUNTIME_BUSY' || msg.code === 'RUNTIME_GUIDE_UNSUPPORTED') {
          // A refusal affects only this guide. A lost receipt never authorizes a resend.
          update(session => {
            const refused = session.pendingRuntimeGuides?.find(guide => guide.id === msg.guideId)
            if (!refused) return {}
            return {
              messages: session.messages.filter(item => item.id !== refused.id || item.type !== 'user_text' || !item.optimisticQueued),
              pendingRuntimeGuides: session.pendingRuntimeGuides?.filter(item => item.id !== refused.id),
              queuedUserMessages: [{ ...refused, delivery: 'rejected' as const }, ...(session.queuedUserMessages ?? [])].sort((a, b) => a.createdAt - b.createdAt),
            }
          })
          break
        }
        const cliRuntime = useSessionCliRuntimeStore.getState()
        const cliSelectionRejected = msg.code === 'CLI_RUNTIME_INVALID' || msg.code === 'CLI_RUNTIME_CHANGE_FAILED' || (
          cliRuntime.statusBySessionId[sessionId] === 'pending' && !msg.requestId &&
          (msg.code === 'SESSION_ENGINE_UNAVAILABLE' ||
            msg.code === 'SIDE_CHAT_RUNTIME_RESTART_UNAVAILABLE' || msg.code === 'MIGRATION_IN_PROGRESS')
        )
        if (cliSelectionRejected || msg.code === 'CLI_RESTART_FAILED') {
          cliRuntime.fail(sessionId)
        }
        if (msg.requestId && msg.permissionType === 'tool' && msg.approvalOutcome === 'rejected') {
          const pending = getPendingPermission(get().sessions[sessionId], msg.requestId)
          if ((msg.code === 'ATTACHMENT_PROCESSING_FAILED' || msg.attachmentAttemptId !== undefined) &&
              msg.attachmentAttemptId !== pending?.attachmentAttemptId) break
          if (!pending?.sourceConflict) restoreRejectedRuntimeSelection(sessionId, pending?.runtimeEcho)
        } else if (!msg.requestId && (msg.code === 'RUNTIME_CONFIG_INVALID' || msg.code === 'CLI_RESTART_FAILED')) {
          const selected = useSessionRuntimeStore.getState().selections[sessionId]
          if (selected && (typeof getProviderIntent(selected) === 'object' || get().sessions[sessionId]?.awaitingRuntime?.legacyTarget)) {
            rejectAccountSelection(sessionId, selected)
          } else {
            update(() => EMPTY_RUNTIME_CONFIRMATION)
            useSessionRuntimeStore.getState().settleSelection(sessionId)
          }
        } else if (!msg.requestId && get().sessions[sessionId]?.awaitingRuntime &&
            (cliSelectionRejected || msg.code === 'SIDE_CHAT_RUNTIME_RESTART_UNAVAILABLE' ||
              msg.code === 'SESSION_ENGINE_UNAVAILABLE' || msg.code === 'MIGRATION_IN_PROGRESS')) {
          // The CLI rejected this attempt. Keep its editable row until the
          // user retries, even if an old successful snapshot arrives later.
          update(() => ({ awaitingRuntime: undefined }))
        }
        const errorMessage = errorRow(msg)
        if (msg.requestId && (msg.permissionType === 'tool' || msg.permissionType === 'computer_use')) {
          update((session) => {
            const pendingPermissions = getPendingPermissionRecord(session)
            const pendingComputerUsePermissions = getPendingComputerUsePermissionRecord(session)
            const requests = msg.permissionType === 'tool' ? pendingPermissions : pendingComputerUsePermissions
            const pending = requests[msg.requestId!]
            const clearUpload = pending && 'attachmentAttemptId' in pending && pending.attachmentAttemptId
              ? { attachmentAttemptId: null } : {}
            if (pending && msg.approvalOutcome === 'rejected' && !('sourceConflict' in pending && pending.sourceConflict)) {
              requests[msg.requestId!] = {
                ...pending, ...clearUpload, submitting: false, inputAttemptId: undefined,
                ...(msg.permissionType === 'tool' && { runtimeEcho: undefined }),
                approvalError: msg.code === 'ATTACHMENT_PROCESSING_FAILED' ? 'permission.attachmentFailed' : undefined,
              }
            } else if (pending && msg.approvalOutcome === 'uncertain') {
              requests[msg.requestId!] = {
                ...pending, ...clearUpload, submitting: true, approvalError: 'permission.outcomeUnknown',
                ...((session.inputAttemptIds || pending.inputAttemptId || msg.inputAttemptId) && { ownerSubmission: 'uncertain' as const }),
              }
            }
            const remaining = Object.values(pendingPermissions)
            return {
              pendingPermissions,
              pendingPermission: remaining[remaining.length - 1] ?? null,
              pendingComputerUsePermissions,
              pendingComputerUsePermission: getCurrentComputerUsePermission(pendingComputerUsePermissions, session.pendingComputerUsePermission),
              messages: [...session.messages, errorMessage],
            }
          })
          wsManager.send(sessionId, { type: 'sync_state' })
          break
        }
        if (msg.code === 'RUNTIME_CONFIG_INVALID' || cliSelectionRejected) {
          // Rejection happens without ending the current runtime. It
          // neither ends the active turn nor invalidates an in-flight history load.
          update((s) => ({ messages: [...s.messages, errorMessage] }))
          break
        }
        // A session error cannot settle an approval. Let the owner prune stale requests.
        clearPendingToolInputDelta(sessionId)
        const session = get().sessions[sessionId]
        const reconcilePermissions = session && hasPendingPermissionRequests(session)
        update((s) => {
          const pendingText = `${s.streamingText}${consumePendingDelta(sessionId)}`
          let newMessages = s.messages
          if (pendingText.trim()) {
            newMessages = appendAssistantTextMessage(newMessages, pendingText, Date.now(), undefined, s.streamingMessageUuid)
          }
          newMessages = dropTailCompactingCompactSummary(newMessages)
          if (s.activeToolUseId) newMessages = stopToolInput(newMessages)
          newMessages = [...newMessages, errorMessage]
          // An untagged send failure can follow a commit or a lost receipt.
          // Retire only the current write, preserving other windows' slow inputs.
          const uncertain = msg.code === 'CLI_NOT_RUNNING' || (msg.code === 'USER_TURN_FAILED' && msg.retryable === false)
          const pendingCliInputs = getPhoneWorkspace() ? s.pendingCliInputs : s.pendingCliInputs?.filter(input =>
            input.messageUuid && !(uncertain && input.messageUuid === s.stopTurnId))
          return {
            messages: newMessages,
            ...EMPTY_TOOL_STREAM,
            ...recoverRuntimeInputs(s, newMessages),
            pendingCliInputs,
            pendingQueuedMessageId: pendingCliInputs?.find(input => input.id === s.pendingQueuedMessageId)?.id,
            chatState: reconcilePermissions ? 'permission_pending' : 'idle',
            // Older sessions can carry just the current request. Keep it locked
            // until its owner confirms the result, including across an API error.
            pendingPermissions: s.pendingPermissions ?? getPendingPermissionRecord(s),
            pendingComputerUsePermissions: s.pendingComputerUsePermissions ?? getPendingComputerUsePermissionRecord(s),
            nativeStopPending: false,
            ...EMPTY_GENERATION,
            activeThinkingId: null,
            ...EMPTY_TEXT_STREAM,
            statusVerb: '',
            apiRetry: null,
            streamingFallback: null,
            historyMutationEpoch: (s.historyMutationEpoch ?? 0) + 1,
          }
        })
        if (reconcilePermissions) wsManager.send(sessionId, { type: 'sync_state' })
        useTabStore.getState().updateTabStatus(sessionId, 'error')
        if (session?.elapsedTimer) {
          clearInterval(session.elapsedTimer)
          update(() => ({ elapsedTimer: null }))
        }
        break
      }

      case 'background_task_stop_failed':
        update((session) => {
          const stoppingBackgroundTaskIds = { ...session.stoppingBackgroundTaskIds }
          delete stoppingBackgroundTaskIds[msg.taskId]
          const task = session.backgroundAgentTasks?.[msg.taskId]
          if (!task && session.historyStatus === 'loading') {
            return {
              stoppingBackgroundTaskIds,
              pendingBackgroundTaskStopFailures: {
                ...session.pendingBackgroundTaskStopFailures,
                [msg.taskId]: msg.message,
              },
            }
          }
          const taskAlreadyFinished = task !== undefined && task.status !== 'running'
          return {
            stoppingBackgroundTaskIds,
            ...(taskAlreadyFinished ? {} : {
              messages: [
                ...session.messages,
                {
                  id: nextId(),
                  type: 'error',
                  message: msg.message,
                  code: 'STOP_BACKGROUND_TASK_FAILED',
                  timestamp: Date.now(),
                },
              ],
              historyMutationEpoch: (session.historyMutationEpoch ?? 0) + 1,
            }),
          }
        })
        break

      case 'team_plan_updated':
        if (msg.sessionId === sessionId) void useTeamPlanStore.getState().refresh(sessionId)
        break

      case 'team_created':
        useTeamStore.getState().handleTeamCreated(
          msg.teamName,
          msg.leadSessionId ?? sessionId,
          teamLifecycleIdentity(msg.incarnationId, msg.createdAt),
        )
        break
      case 'team_update':
        useTeamStore.getState().handleTeamUpdate(
          msg.teamName,
          msg.members,
          teamLifecycleIdentity(msg.incarnationId, msg.createdAt),
          msg.leadSessionId ?? sessionId,
        )
        break
      case 'team_workbench_updated':
        useTeamStore.getState().handleTeamWorkbenchUpdated(
          msg.teamName,
          teamLifecycleIdentity(msg.incarnationId, msg.createdAt),
          msg.leadSessionId ?? sessionId,
        )
        break
      case 'team_deleted':
        useTeamStore.getState().handleTeamDeleted(
          msg.teamName,
          msg.leadSessionId ?? sessionId,
          teamLifecycleIdentity(msg.incarnationId, msg.createdAt),
        )
        break
      case 'task_update':
        break
      case 'prompt_suggestion': {
        const session = get().sessions[sessionId]
        // A late prediction for a turn the user already moved past is stale.
        if (!session || session.chatState !== 'idle' || session.queuedUserMessages?.length) break
        if (session.promptSuggestion === msg.suggestion) break
        update(() => ({ promptSuggestion: msg.suggestion }))
        break
      }
      case 'theme_preview': {
        if (!isSideChatSession(sessionId)) break
        void import('./themeStore').then(({ useThemeStore }) => {
          useThemeStore.getState().applyStudioPreview(msg.draft)
        })
        break
      }
      case 'session_title_updated':
        useSessionStore.getState().updateSessionTitle(msg.sessionId, msg.title)
        useTabStore.getState().updateTabTitle(msg.sessionId, msg.title)
        break
      case 'system_notification':
        if (msg.subtype === 'scheduled_tasks_changed') {
          void useTaskStore.getState().fetchTasks()
          break
        }
        if (msg.subtype === 'session_state_changed') {
          const runState = (msg.data as { state?: unknown } | undefined)?.state
          if (runState === 'running' || runState === 'idle') {
            update(session => ({
              cliRunState: runState,
              ...(runState === 'running' && session.chatState === 'idle' && session.cliRunState !== 'running' && {
                turnStartRevision: (session.turnStartRevision ?? 0) + 1,
              }),
            }))
          }
        }
        if (msg.subtype === 'session_collaboration_updated') {
          // Collaboration creates/renames sibling sessions and delivers messages
          // into this transcript; refresh the list so titles resolve. History
          // refetch is only the idle fallback — a busy session already receives
          // the delivery through the live replay stream, and refetching mid-turn
          // on every lifecycle event would churn the streaming view.
          void refreshCollaborationSessionList()
          const target = (msg.data as { sessionId?: unknown } | undefined)?.sessionId
          const affectedId = typeof target === 'string' ? target : sessionId
          const affected = get().sessions[affectedId]
          if (
            affected &&
            affected.chatState === 'idle' &&
            affected.historyBootstrapDisabled !== true &&
            affected.awaitingReconnectSync !== true
          ) {
            scheduleCollaborationHistoryRefresh(affectedId)
          }
        }
        if (msg.subtype === 'slash_commands' && Array.isArray(msg.data)) {
          const owner = connectionSignal()
          const incomingCommands = normalizeSlashCommandList(msg.data)
          update((session) => ({
            slashCommands: mergeSlashCommandUpdates(session.slashCommands, incomingCommands),
          }))
          void sessionsApi.getSlashCommands(sessionId)
            .then(({ commands }) => {
              if (owner.aborted || !get().sessions[sessionId]) return
              set((s) => ({
                sessions: updateSessionIn(s.sessions, sessionId, () => ({
                  slashCommands: normalizeSlashCommandList(commands),
                })),
              }))
            })
            .catch(() => {
              // Keep the last known local + CLI union when the authoritative refresh is unavailable.
            })
        }
        if (msg.subtype === 'session_cleared') {
          pendingOwnedTaskEvents.delete(sessionId)
          advanceHistoryLifecycle(sessionId)
          const session = get().sessions[sessionId]
          if (session?.elapsedTimer) clearInterval(session.elapsedTimer)
          update(current => ({
            messages: [],
            ...EMPTY_RUNTIME_CONFIRMATION,
            ...EMPTY_TEXT_STREAM,
            ...EMPTY_TOOL_STREAM,
            activeThinkingId: null,
            pendingPermission: null,
            pendingPermissions: {},
            ...retireRuntimeApprovals(current),
            pendingComputerUsePermission: null,
            pendingComputerUsePermissions: {},
            chatState: 'idle',
            elapsedTimer: null,
            elapsedSeconds: 0,
            statusVerb: '',
            apiRetry: null,
            streamingFallback: null,
            tokenUsage: { input_tokens: 0, output_tokens: 0 },
            streamingResponseChars: 0,
            ...EMPTY_GENERATION,
            lastGeneration: undefined,
            slashCommands: [],
            activeGoal: null,
            backgroundAgentTasks: {},
            stoppingBackgroundTaskIds: {},
            agentTaskNotifications: {},
            pendingBackgroundTaskStopFailures: {},
            stopAllSubagentsRequested: false,
            awaitingReconnectSync: false,
            preHydrationSocketGapPending: false,
            queuedUserMessages: [],
            queuedEdit: undefined,
            pendingQueuedMessageId: undefined,
            pendingRuntimeGuides: undefined,
            pendingCliInputs: undefined,
            cliRefusalPendingIdle: undefined,
            pendingRuntimeAttachment: undefined,
            historyMutationEpoch: (session?.historyMutationEpoch ?? 0) + 1,
            historyStatus: 'ready',
            rewindHistoryRetry: undefined,
            historyPage: undefined,
            historyWindowed: false,
            historyHydrated: true,
            historyError: null,
          }))
          clearPendingDelta(sessionId)
          clearPendingToolInputDelta(sessionId)
          clearPendingTaskToolUseIds(sessionId)
          clearPendingToolParentUseIds(sessionId)
          useCLITaskStore.getState().clearTasks(sessionId)
          useWorkflowStore.getState().clearSession(sessionId)
          useSessionStore.getState().updateSessionTitle(sessionId, 'New Session')
          useSessionStore.getState().updateSessionMessageCount(sessionId, 0)
          useTabStore.getState().updateTabTitle(sessionId, 'New Session')
          useTabStore.getState().updateTabStatus(sessionId, 'idle')
        }
        if (msg.subtype === 'compact_boundary') {
          const metadata = compactMetadataFromUnknown(msg.data)
          update((session) => ({
            chatState: session.chatState === 'compacting' ? 'thinking' : session.chatState,
            statusVerb: session.chatState === 'compacting' ? '' : session.statusVerb,
            compactCount: (session.compactCount ?? 0) + 1,
            messages: appendOrUpdateTailCompactSummary(
              session.messages,
              {
                title: typeof msg.message === 'string' && msg.message.trim()
                  ? msg.message
                  : 'Context compacted',
                phase: 'complete',
                ...metadata,
              },
              Date.now(),
            ),
          }))
        }
        if (msg.subtype === 'compact_summary') {
          const summary = extractCompactSummaryContent(msg.message)
          if (summary) {
            update((session) => ({
              messages: appendOrUpdateTailCompactSummary(
                session.messages,
                {
                  title: 'Context compacted',
                  phase: 'complete',
                  summary,
                  ...compactMetadataFromUnknown(msg.data),
                },
                Date.now(),
              ),
            }))
          }
        }
        if (msg.subtype === 'memory_saved') {
          const files = normalizeMemoryEventFiles(msg.data)
          if (files.length > 0) {
            const { uuid, timestamp } = msg.data as { uuid?: unknown; timestamp?: unknown }
            const id = typeof uuid === 'string' ? nonEmptyHistoryIdentityPart(uuid) : undefined
            update((session) => {
              if (id && session.messages.some(item => item.type === 'memory_event' && item.id === id)) return {}
              const receipt: UIMessage = {
                id: id ?? nextId(),
                type: 'memory_event',
                event: 'saved',
                files,
                message: msg.message,
                teamCount: normalizeMemoryTeamCount(msg.data),
                timestamp: typeof timestamp === 'string' ? transcriptTimestamp(timestamp) : Date.now(),
              }
              if (id) memoryReceiptSources.set(receipt, 'live')
              return {
                historyMutationEpoch: (session.historyMutationEpoch ?? 0) + 1,
                memoryReceiptRevision: (session.memoryReceiptRevision ?? 0) + (id ? 1 : 0),
                messages: [...session.messages, receipt],
              }
            })
          }
        }
        if (msg.subtype === 'goal_event') {
          const goalEvent = normalizeGoalEventData(msg.data, msg.message)
          if (goalEvent) {
            update((session) => ({
              activeGoal: applyGoalEventToActiveGoal(session.activeGoal ?? null, goalEvent, Date.now()),
              activeGoalRevision: (session.activeGoalRevision ?? 0) +
                (goalEvent.action === 'message' ? 0 : 1),
              ...((goalEvent.action === 'cleared' || goalEvent.action === 'created' || goalEvent.action === 'replaced') && {
                goalResetRevision: (session.activeGoalRevision ?? 0) + 1,
              }),
              historyMutationEpoch: (session.historyMutationEpoch ?? 0) + 1,
              stopAllSubagentsRequested: false,
              messages: [
                ...session.messages,
                {
                  id: nextId(),
                  type: 'goal_event',
                  ...goalEvent,
                  timestamp: Date.now(),
                },
              ],
            }))
          }
        }
        if (
          (msg.subtype === 'task_started' || msg.subtype === 'task_progress') &&
          msg.data &&
          typeof msg.data === 'object'
        ) {
          const data = msg.data as Record<string, unknown>
          // Workflow ownership is durable even before a detail page has
          // registered its synthetic session. Keep the persisted source
          // session on the run and let the owner selector project it into the
          // detail page; background-task rows below still need the explicit
          // source-owner-to-synthetic join.
          const workflow = useWorkflowStore.getState().handleTaskEvent(sessionId, msg.subtype, data)
          if (workflow === false) break
          const targets = taskEventTargets(sessionId, data)
          if (targets.length === 0) {
            bufferUnroutedOwnedTaskEvent(sessionId, msg.subtype, data)
          }
          for (const target of targets) {
            const targetSessionId = target.sessionId
            const taskEvent = normalizeBackgroundAgentTaskEvent(
              projectOwnedTaskEventData(data, target.eventIdPrefix),
              msg.subtype,
              get().sessions[targetSessionId]?.backgroundAgentTasks,
            )
            if (!taskEvent || !get().sessions[targetSessionId]) continue
            if (workflow) taskEvent.workflowRunId = workflow.runId
            const now = Date.now()
            let shouldUpdateIdleTabStatus = false
            let hasRunningBackgroundAgentsAfterUpdate = false
            set((state) => ({
              sessions: updateSessionIn(state.sessions, targetSessionId, (targetSession) => {
              const backgroundAgentTasks = upsertBackgroundAgentTask(
                targetSession.backgroundAgentTasks ?? {},
                taskEvent,
                now,
                { workflowAttemptBoundary: !!workflow || msg.subtype === 'task_started' },
              )
              shouldUpdateIdleTabStatus = targetSession.chatState === 'idle'
              hasRunningBackgroundAgentsAfterUpdate = hasRunningBackgroundTasks(backgroundAgentTasks)
              const task = backgroundAgentTasks[taskEvent.taskId]
              const agentTaskNotifications = mergeAgentTaskNotificationRecords(
                targetSession.agentTaskNotifications, {}, backgroundAgentTasks,
              )
              const stoppingBackgroundTaskIds = { ...targetSession.stoppingBackgroundTaskIds }
              if (
                msg.subtype === 'task_started' &&
                targetSession.stopAllSubagentsRequested &&
                task &&
                isCancellableSubagentTask(task)
              ) {
                stoppingBackgroundTaskIds[task.taskId] = true
              }
              return {
                ...buildBackgroundTaskSessionUpdate(targetSession, backgroundAgentTasks, task, now),
                ...(workflow?.runId && {
                  pendingBackgroundContinue: pendingAfterWorkflowUpdate(targetSession, taskEvent.workflowRunId, taskEvent.taskId),
                }),
                agentTaskNotifications,
                stoppingBackgroundTaskIds,
                historyMutationEpoch: (targetSession.historyMutationEpoch ?? 0) + 1,
              }
              }),
            }))
            if (shouldUpdateIdleTabStatus) {
              useTabStore.getState().updateTabStatus(
                targetSessionId,
                hasRunningBackgroundAgentsAfterUpdate ? 'running' : 'idle',
              )
            }
          }
        }
        if (
          msg.subtype === 'task_notification' &&
          msg.data &&
          typeof msg.data === 'object'
        ) {
          const data = msg.data as Record<string, unknown>
          const workflow = useWorkflowStore.getState().handleTaskEvent(sessionId, 'task_notification', data)
          if (workflow === false) break
          const ownedBySubagent = Boolean(readNonEmptyString(data, 'owner_agent_id', 'ownerAgentId'))
          const targets = taskEventTargets(sessionId, data)
          if (targets.length === 0) {
            bufferUnroutedOwnedTaskEvent(sessionId, 'task_notification', data)
          }
          for (const target of targets) {
            const targetSessionId = target.sessionId
            const projectedData = projectOwnedTaskEventData(data, target.eventIdPrefix)
            const taskEvent = normalizeBackgroundAgentTaskEvent(
              projectedData,
              'task_notification',
              get().sessions[targetSessionId]?.backgroundAgentTasks,
            )
            if (!taskEvent || !get().sessions[targetSessionId]) continue
            if (workflow) {
              taskEvent.workflowRunId = workflow.runId
              taskEvent.status = workflow.status
              const current = get().sessions[targetSessionId]?.backgroundAgentTasks?.[taskEvent.taskId]
              // An owner page may be receiving a buffered receipt for the
              // first time even when the source already knows the terminal.
              if (current?.status === workflow.status && current.status !== 'running') continue
            }
            const now = Date.now()
            let shouldUpdateIdleTabStatus = false
            let hasRunningBackgroundAgentsAfterUpdate = false
            set((state) => ({
              sessions: updateSessionIn(state.sessions, targetSessionId, (session) => {
              const backgroundAgentTasks = upsertBackgroundAgentTask(
                session.backgroundAgentTasks ?? {},
                taskEvent,
                now,
                { workflowAttemptBoundary: !!workflow },
              )
              shouldUpdateIdleTabStatus = session.chatState === 'idle'
              hasRunningBackgroundAgentsAfterUpdate = hasRunningBackgroundTasks(backgroundAgentTasks)
              const task = backgroundAgentTasks[taskEvent.taskId]
              const notification: AgentTaskNotification | undefined = task?.toolUseId && taskEvent.status !== 'running'
                ? {
                    taskId: task.taskId,
                    toolUseId: task.toolUseId,
                    status: taskEvent.status,
                    workflowRunId: task.workflowRunId,
                    summary: taskEvent.summary,
                    result: taskEvent.result,
                    outputFile: taskEvent.outputFile,
                    usage: taskEvent.usage,
                  }
                : undefined
              const stoppingBackgroundTaskIds = { ...session.stoppingBackgroundTaskIds }
              delete stoppingBackgroundTaskIds[taskEvent.taskId]
              // A task owned by a subagent reports to that subagent, not here.
              const continuesModel = task && !ownedBySubagent &&
                taskResultReachesModel(task, taskEvent.status)
              return {
                ...buildBackgroundTaskSessionUpdate(session, backgroundAgentTasks, task, now),
                ...(continuesModel
                  ? {
                      pendingBackgroundContinue: [
                        ...(pendingAfterWorkflowUpdate(session, task.workflowRunId, task.taskId) ?? []),
                        { taskId: task.taskId, summary: taskEvent.summary ?? task.description ?? '' },
                      ],
                    }
                  : {}),
                stoppingBackgroundTaskIds,
                agentTaskNotifications: mergeAgentTaskNotificationRecords(
                  notification ? { [notification.toolUseId]: notification } : {},
                  session.agentTaskNotifications,
                  backgroundAgentTasks,
                ),
                historyMutationEpoch: (session.historyMutationEpoch ?? 0) + 1,
              }
              }),
            }))
            if (shouldUpdateIdleTabStatus) {
              useTabStore.getState().updateTabStatus(
                targetSessionId,
                hasRunningBackgroundAgentsAfterUpdate ? 'running' : 'idle',
              )
            }
          }
        }
        break
      case 'pong':
        break
    }
  },
  })
})

function updateOptimisticSessionTitle(sessionId: string, content: string): void {
  const title = deriveSessionTitle(content)
  if (!title) return

  const session = useSessionStore.getState().sessions.find((item) => item.id === sessionId)
  if (!session || session.messageCount > 0 || !isPlaceholderSessionTitle(session.title)) return

  useSessionStore.getState().updateSessionTitle(sessionId, title)
  useTabStore.getState().updateTabTitle(sessionId, title)
}

// ─── History mapping helpers ─────────

type AssistantHistoryBlock = { type: string; text?: string; thinking?: string; name?: string; id?: string; original_tool_use_id?: string; input?: unknown }
type UserHistoryBlock = { type: string; text?: string; tool_use_id?: string; original_tool_use_id?: string; content?: unknown; is_error?: boolean; source?: { data?: string; media_type?: string }; mimeType?: string; media_type?: string; name?: string }

const TASK_NOTIFICATION_RE = /^<task-notification>\s*[\s\S]*<\/task-notification>$/i
const GOAL_EVENT_ACTIONS = new Set<GoalEventAction>([
  'created',
  'replaced',
  'status',
  'paused',
  'resumed',
  'completed',
  'cleared',
  'message',
])

/**
 * Check if text is a teammate-message (internal agent-to-agent communication).
 * Uses full open+close tag match to avoid false positives on user text
 * that merely mentions the tag name (e.g., pasting code or discussing the protocol).
 */
function isTeammateMessage(text: string): boolean {
  return text.includes('<teammate-message') && text.includes('</teammate-message>')
}

const SIMPLE_IMAGE_SOURCE_RE = /^\[Image source: (.+)\]$/
const DETAILED_IMAGE_SOURCE_RE = /^\[Image: source: (.+?)(?:, original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by \d+(?:\.\d+)? to map to original image\.)?\]$/
const IMAGE_RESIZE_METADATA_RE = /^\[Image: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by \d+(?:\.\d+)? to map to original image\.\]$/
const VISUAL_SELECTION_PROMPT_HEADER = '请根据截图中编号 1 的蓝色标注修改本地前端。'

type VisualSelectionHistoryItem = {
  number: number
  displayName: string
  selector?: string
  note?: string
}

type VisualSelectionHistoryDisplay = {
  batch: boolean
  items: VisualSelectionHistoryItem[]
}

function getHistoryImageMediaType(block: UserHistoryBlock): string {
  const mediaType = block.source?.media_type ?? block.mimeType ?? block.media_type
  return mediaType?.startsWith('image/') ? mediaType : 'image/png'
}

function normalizeHistoryImageData(data: string | undefined, mediaType: string): string | undefined {
  const trimmed = data?.trim()
  if (!trimmed) return undefined
  if (/^data:image\//i.test(trimmed)) return trimmed
  return `data:${mediaType};base64,${trimmed}`
}

function extractImageMetadataSourcePath(text: string): string | undefined {
  const trimmed = text.trim()
  const simpleMatch = trimmed.match(SIMPLE_IMAGE_SOURCE_RE)
  if (simpleMatch?.[1]) return simpleMatch[1]
  const detailedMatch = trimmed.match(DETAILED_IMAGE_SOURCE_RE)
  if (detailedMatch?.[1]) return detailedMatch[1]
  return undefined
}

function isGeneratedImageMetadataText(text: string): boolean {
  return Boolean(extractImageMetadataSourcePath(text)) || IMAGE_RESIZE_METADATA_RE.test(text.trim())
}

/**
 * Strip the generated image-metadata lines (`[Image source: …]`, resize notes)
 * that the server appends to a user turn's text. The optimistic message never
 * carried them, so live-replay dedupe must normalize them away first — otherwise
 * `findCurrentTurnUserMessageIndex` never matches and the raw prompt leaks in as
 * a duplicate bubble. This was most visible on Windows, where the appended
 * absolute upload path (`[Image source: C:\Users\…\uploads\…png]`) made the
 * mismatch obvious, but it affects any message that carries an image.
 */
export function stripGeneratedImageMetadataLines(text: string, imageCount = Infinity): string {
  const lines = text.replace(/\r\n?/g, '\n').trim().split('\n')
  const minimum = Math.max(0, lines.length - imageCount)
  while (lines.length > minimum && isGeneratedImageMetadataText(lines[lines.length - 1]!)) lines.pop()
  return lines.join('\n').trim()
}

function parseVisualSelectionHistoryPrompt(text: string): VisualSelectionHistoryDisplay | null {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const header = lines[0]?.trim()
  if (header === VISUAL_SELECTION_BATCH_PROMPT_HEADER) {
    const items: VisualSelectionHistoryDisplay['items'] = []
    for (let index = 1; index < lines.length; index += 1) {
      const match = lines[index]?.trim().match(/^\[元素 (\d+)\]$/)
      if (!match) continue
      const number = Number(match[1])
      const endMarker = `[元素 ${number} 结束]`
      const block: string[] = []
      index += 1
      while (index < lines.length && lines[index]?.trim() !== endMarker) {
        block.push(lines[index] ?? '')
        index += 1
      }
      const parsedItem = parseVisualSelectionItem(block, number)
      if (parsedItem) items.push(parsedItem)
    }
    return items.length ? { batch: true, items } : null
  }
  if (header !== VISUAL_SELECTION_PROMPT_HEADER) return null

  const item = parseVisualSelectionItem(lines.slice(1), 1)
  return item ? { batch: false, items: [item] } : null
}

function parseVisualSelectionItem(
  lines: string[],
  number: number,
): VisualSelectionHistoryItem | null {
  let displayName: string | undefined
  let selector: string | undefined
  let note: string | undefined

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]?.trim() ?? ''
    if (line.startsWith('目标元素：')) {
      displayName = line.slice('目标元素：'.length).trim()
    } else if (line.startsWith('Selector：')) {
      selector = line.slice('Selector：'.length).trim()
    } else if (line === '用户注释：') {
      const noteLines: string[] = []
      for (let noteIndex = index + 1; noteIndex < lines.length; noteIndex += 1) {
        const noteLine = lines[noteIndex] ?? ''
        if (noteLine.trim() === VISUAL_SELECTION_PROMPT_FOOTER) break
        noteLines.push(noteLine)
      }
      const trimmedNote = noteLines.join('\n').trim()
      note = trimmedNote || undefined
      break
    }
  }

  return displayName ? {
    number,
    displayName,
    ...(selector ? { selector } : {}),
    ...(note ? { note } : {}),
  } : null
}

function applyVisualSelectionHistoryDisplay(attachments: UIAttachment[], display: VisualSelectionHistoryDisplay): void {
  const imageAttachments = attachments.filter((attachment) => attachment.type === 'image')
  display.items.forEach((item, index) => {
    const imageAttachment = imageAttachments[index]
    if (!imageAttachment) return
    imageAttachment.name = item.displayName
    if (item.selector) imageAttachment.quote = item.selector
    if (item.note) imageAttachment.note = item.note
    if (display.batch) imageAttachment.selectionNumber = item.number
  })
}

function normalizeHistoryImageAttachment(block: UserHistoryBlock): UIAttachment {
  const mediaType = getHistoryImageMediaType(block)
  return {
    type: 'image',
    name: block.name || 'image',
    data: normalizeHistoryImageData(block.source?.data, mediaType),
    mimeType: mediaType,
  }
}

function applyImageMetadataSourcePaths(attachments: UIAttachment[], sourcePaths: string[]): void {
  let imageIndex = 0
  for (const sourcePath of sourcePaths) {
    const attachment = attachments
      .slice(imageIndex)
      .find((candidate) => candidate.type === 'image')
    if (!attachment) return
    imageIndex = attachments.indexOf(attachment) + 1
    attachment.path = sourcePath
    if (!attachment.name || attachment.name === 'image') {
      attachment.name = attachmentName(sourcePath)
    }
  }
}

function extractHistoryTextBlocks(content: unknown): string[] {
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []

  return content
    .flatMap((block) => {
      if (!block || typeof block !== 'object') return []
      const record = block as Record<string, unknown>
      return record.type === 'text' && typeof record.text === 'string'
        ? [record.text]
        : []
    })
    .map((text) => text.trim())
    .filter(Boolean)
}

type BackgroundContinueTask = { taskId: string; summary: string }

function pendingAfterWorkflowUpdate(session: PerSessionState, runId: string | undefined, taskId: string) {
  return session.pendingBackgroundContinue?.filter(pending =>
    pending.taskId !== taskId && (!runId || session.backgroundAgentTasks?.[pending.taskId]?.workflowRunId !== runId))
}

const BACKGROUND_CONTINUE_SUMMARY_LIMIT = 160

/**
 * Whether the CLI hands this terminal result back to the model. stopTask
 * suppresses a stopped shell's notification and only emits the SDK bookend,
 * so no turn follows it; a stopped agent still reports its partial result.
 */
function taskResultReachesModel(
  task: BackgroundAgentTask,
  status: BackgroundAgentTask['status'],
): boolean {
  if (status === 'completed' || status === 'failed') return true
  return status === 'stopped' &&
    (task.taskType === 'local_agent' || task.taskType === 'remote_agent')
}

function buildBackgroundContinueNotice(summaries: string[]): string {
  const unique = [...new Set(summaries.map((summary) => {
    const trimmed = summary.trim()
    return trimmed.length > BACKGROUND_CONTINUE_SUMMARY_LIMIT
      ? `${trimmed.slice(0, BACKGROUND_CONTINUE_SUMMARY_LIMIT)}…`
      : trimmed
  }).filter(Boolean))]
  return unique.length > 0
    ? t('chat.backgroundContinue', { summary: unique.join(' · ') })
    : t('chat.backgroundContinueGeneric')
}

/**
 * The line shown where a turn opened by background task results starts.
 * Without it the reply looks like the model woke up on its own long after the
 * chat went idle. The task ids match the live line to its transcript copy.
 */
function buildBackgroundContinueMessage(
  tasks: BackgroundContinueTask[],
  timestamp: number,
  transcriptMessageId?: string,
): Extract<UIMessage, { type: 'system' }> {
  return {
    id: transcriptMessageId ?? nextId(),
    type: 'system',
    content: buildBackgroundContinueNotice(tasks.map((task) => task.summary)),
    backgroundContinueTaskIds: tasks.map((task) => task.taskId),
    ...(transcriptMessageId ? { transcriptMessageId } : {}),
    timestamp,
  }
}

function isTaskNotificationContent(content: unknown): boolean {
  const textBlocks = extractHistoryTextBlocks(content)
  return textBlocks.length > 0 && textBlocks.every((text) => extractTaskNotificationXml(text) !== null)
}

function extractTaskNotificationXml(text: string): string | null {
  const trimmed = text.trim()
  if (TASK_NOTIFICATION_RE.test(trimmed)) return trimmed
  return trimmed.match(/<task-notification>\s*[\s\S]*?<\/task-notification>/i)?.[0] ?? null
}

function decodeXmlText(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
}

function readXmlTag(xml: string, tag: string): string | undefined {
  const match = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i'))
  return match?.[1] ? decodeXmlText(match[1].trim()) : undefined
}

function readNonEmptyString(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function readRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function indexHistoryToolCalls(messages: MessageEntry[]) {
  const calls = new Map<string, { block: AssistantHistoryBlock; parentToolUseId?: string; index: number } | null>()
  for (const [index, message] of messages.entries()) {
    if ((message.type !== 'assistant' && message.type !== 'tool_use') || !Array.isArray(message.content)) continue
    for (const block of message.content as AssistantHistoryBlock[]) {
      if (block.type !== 'tool_use' || typeof block.id !== 'string' || !block.id.trim()) continue
      // Old receipts only have a tool ID. Allow that fallback only when unique.
      const call = { block, parentToolUseId: message.parentToolUseId, index }
      const legacy = toolStreamKey(block.id)
      const exact = toolStreamKey(block.id, message.id)
      calls.set(legacy, calls.has(legacy) ? null : call)
      calls.set(exact, calls.has(exact) ? null : call)
    }
  }
  return calls
}

function normalizeHistoryToolResultContent(block: UserHistoryBlock, toolUseResult: unknown, toolName?: string): unknown {
  const { content } = block
  if (!toolName || block.is_error) return content
  const result = readRecord(toolUseResult)
  if (toolName === 'ScheduledTask') {
    const body = parseScheduledTaskResult(toolName, content, block.is_error, 'history')
    if (body) return readRecord(content) ? body : content
    return parseScheduledTaskResult(toolName, result, block.is_error, 'history') ?? content
  }
  if (toolName !== 'AskUserQuestion') return content
  const answers = readRecord(result?.answers)
  if (!result || !answers || !Array.isArray(result.questions)) return content
  return {
    questions: result.questions,
    answers,
    ...(result.selectionSource === 'automatic' ? { selectionSource: 'automatic' } : {}),
  }
}

function parseJsonRecord(value: unknown): Record<string, unknown> | null {
  const record = readRecord(value)
  if (record) return record
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    return readRecord(JSON.parse(trimmed))
  } catch {
    return null
  }
}

function getStoppedBackgroundTaskFromToolResult(
  toolUse: ToolCall | undefined,
  content: unknown,
): (Partial<BackgroundAgentTask> & Pick<BackgroundAgentTask, 'taskId' | 'status'>) | null {
  if (!toolUse || !TASK_STOP_TOOL_NAMES.has(toolUse.toolName)) return null

  const input = readRecord(toolUse.input) ?? {}
  const output = parseJsonRecord(content) ?? {}
  const taskId = readNonEmptyString(output, 'task_id', 'taskId') ??
    readNonEmptyString(input, 'task_id', 'taskId', 'shell_id', 'shellId')
  if (!taskId) return null

  return {
    taskId,
    status: 'stopped',
    taskType: readNonEmptyString(output, 'task_type', 'taskType'),
    description: readNonEmptyString(output, 'command', 'description', 'message'),
    summary: readNonEmptyString(output, 'message'),
  }
}

function normalizeBackgroundTaskUsage(value: unknown): BackgroundAgentTaskUsage | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const usage: BackgroundAgentTaskUsage = {}
  const totalTokens = record.total_tokens ?? record.totalTokens
  const toolUses = record.tool_uses ?? record.toolUses
  const durationMs = record.duration_ms ?? record.durationMs
  if (typeof totalTokens === 'number') usage.totalTokens = totalTokens
  if (typeof toolUses === 'number') usage.toolUses = toolUses
  if (typeof durationMs === 'number') usage.durationMs = durationMs
  return Object.keys(usage).length > 0 ? usage : undefined
}

function normalizeBackgroundAgentTaskEvent(
  data: unknown,
  subtype: string,
  current: Record<string, BackgroundAgentTask> = {},
): Partial<BackgroundAgentTask> & Pick<BackgroundAgentTask, 'taskId' | 'status'> | null {
  if (!data || typeof data !== 'object') return null
  const record = data as Record<string, unknown>
  const taskId = readNonEmptyString(record, 'task_id', 'taskId')
  const anchor = readNonEmptyString(record, 'tool_use_id', 'toolUseId')
  const toolUseId = taskId && anchor === taskId ? current[taskId]?.toolUseId ?? anchor : anchor
  const id = toolUseId && (!taskId || taskId === toolUseId)
    ? resolveLegacyTaskId(toolUseId, confirmedTaskIdsByTool(Object.values(current)))
    : taskId
  if (!id) return null

  const rawStatus = readNonEmptyString(record, 'status')
  const status = rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'stopped'
    ? rawStatus
    : rawStatus === 'killed'
      ? 'stopped'
      : subtype === 'task_notification'
        ? 'completed'
        : 'running'

  return {
    taskId: id,
    toolUseId,
    status,
    description: readNonEmptyString(record, 'description', 'message', 'title'),
    taskType: readNonEmptyString(record, 'task_type', 'taskType'),
    workflowName: readNonEmptyString(record, 'workflow_name', 'workflowName'),
    workflowRunId: readNonEmptyString(record, 'workflow_run_id', 'workflowRunId'),
    prompt: readNonEmptyString(record, 'prompt'),
    result: readNonEmptyString(record, 'result'),
    summary: readNonEmptyString(record, 'summary'),
    lastToolName: readNonEmptyString(record, 'last_tool_name', 'lastToolName'),
    outputFile: readNonEmptyString(record, 'output_file', 'outputFile'),
    usage: normalizeBackgroundTaskUsage(record.usage),
  }
}

function upsertBackgroundAgentTask(
  current: Record<string, BackgroundAgentTask>,
  event: Partial<BackgroundAgentTask> & Pick<BackgroundAgentTask, 'taskId' | 'status'>,
  now: number,
  options?: { workflowAttemptBoundary?: boolean },
): Record<string, BackgroundAgentTask> {
  const directExisting = current[event.taskId]
  const workflowRunPeerKeys = event.workflowRunId
    ? Object.keys(current).filter((key) =>
      key !== event.taskId && current[key]?.workflowRunId === event.workflowRunId)
    : []
  const workflowRunMatchKey = !directExisting && event.workflowRunId
    ? workflowRunPeerKeys[0]
    : undefined
  const workflowRunMatch = workflowRunMatchKey
    ? current[workflowRunMatchKey]
    : undefined
  const replacesWorkflowAttempt = Boolean(
    workflowRunMatchKey && workflowRunMatchKey !== event.taskId,
  )

  if (replacesWorkflowAttempt && !options?.workflowAttemptBoundary) {
    if (event.status !== 'running' || workflowRunMatch?.status === 'running') return current
  }

  const existingKey = directExisting
    ? event.taskId
    : workflowRunMatchKey ?? backgroundTaskAlias(current, event)?.taskId
  // A resumed workflow is a fresh task snapshot. Carrying the old terminal
  // summary/result/usage into it makes the single surviving row lie about the
  // attempt that is actually running.
  const existing = replacesWorkflowAttempt
    ? undefined
    : existingKey
      ? current[existingKey]
      : undefined
  const next = { ...current }
  if (replacesWorkflowAttempt || options?.workflowAttemptBoundary) {
    for (const key of workflowRunPeerKeys) delete next[key]
  }
  if (existingKey && existingKey !== event.taskId) {
    delete next[existingKey]
  }
  const startsNewLifecycle = Boolean(existing && (
    (existing.status !== 'running' && event.status === 'running') ||
    (existing.status !== 'running' && event.status !== 'running' && hasTerminalTaskPayloadChanged(existing, event))
  ))
  return {
    ...next,
    [event.taskId]: {
      taskId: event.taskId,
      toolUseId: event.toolUseId ?? existing?.toolUseId,
      status: event.status,
      description: event.description ?? existing?.description,
      taskType: event.taskType ?? existing?.taskType,
      workflowName: event.workflowName ?? existing?.workflowName,
      workflowRunId: event.workflowRunId ?? existing?.workflowRunId,
      prompt: event.prompt ?? existing?.prompt,
      result: event.result ?? existing?.result,
      summary: event.summary ?? existing?.summary,
      lastToolName: event.lastToolName ?? existing?.lastToolName,
      outputFile: event.outputFile ?? existing?.outputFile,
      usage: event.usage ?? existing?.usage,
      startedAt: startsNewLifecycle ? now : existing?.startedAt ?? event.startedAt ?? now,
      updatedAt: now,
    },
  }
}

function resolveActiveBackgroundTaskIds(
  snapshot: Set<string>,
  tasks: Record<string, BackgroundAgentTask>,
  notifications: Record<string, AgentTaskNotification> = {},
): Set<string> {
  const records = Object.values(tasks)
  const owners = confirmedTaskIdsByTool([...records, ...Object.values(notifications)])
  const active = new Set<string>()
  for (const id of snapshot) {
    const taskId = tasks[id] ? id : resolveLegacyTaskId(id, owners)
    if (taskId) active.add(taskId)
  }
  // An ambiguous legacy snapshot proves neither a restart nor a completion.
  for (const task of records) {
    if (task.status !== 'running' || !task.toolUseId || tasks[task.toolUseId]) continue
    if (snapshot.has(task.toolUseId) && owners.get(task.toolUseId) === null) active.add(task.taskId)
  }
  return active
}

function reconcileBackgroundAgentTasksWithActiveSnapshot(
  current: Record<string, BackgroundAgentTask>,
  active: Set<string>,
  now: number,
): { tasks: Record<string, BackgroundAgentTask>; changed: boolean } {
  let changed = false
  const tasks = Object.fromEntries(
    Object.entries(current).map(([key, task]) => {
      if (active.has(task.taskId)) {
        if (task.status === 'running' || task.workflowRunId) return [key, task]
        changed = true
        return [key, restartBackgroundTaskFromSnapshot(task, now)]
      }
      if (task.status !== 'running') return [key, task]
      changed = true
      // The snapshot proves only that the task settled. History reconciliation
      // below replaces this fallback with failed/stopped when that bookend exists.
      return [key, { ...task, status: 'completed' as const, updatedAt: now }]
    }),
  )
  return { tasks: changed ? tasks : current, changed }
}

function clearAgentTaskNotificationsForActiveSnapshot(
  current: Record<string, AgentTaskNotification>,
  active: Set<string>,
): Record<string, AgentTaskNotification> {
  let changed = false
  const notifications = Object.fromEntries(
    Object.entries(current).filter(([, notification]) => {
      if (notification.workflowRunId) return true
      const keep = !active.has(notification.taskId)
      if (!keep) changed = true
      return keep
    }),
  )
  return changed ? notifications : current
}

function hasTerminalTaskPayloadChanged(
  existing: BackgroundAgentTask,
  event: Partial<BackgroundAgentTask> & Pick<BackgroundAgentTask, 'taskId' | 'status'>,
): boolean {
  return event.summary != null && event.summary !== existing.summary ||
    event.result != null && event.result !== existing.result ||
    event.outputFile != null && event.outputFile !== existing.outputFile ||
    event.usage != null && !areBackgroundTaskUsageEqual(event.usage, existing.usage)
}

function areBackgroundTaskUsageEqual(
  a: BackgroundAgentTaskUsage | undefined,
  b: BackgroundAgentTaskUsage | undefined,
): boolean {
  return a?.totalTokens === b?.totalTokens &&
    a?.toolUses === b?.toolUses &&
    a?.durationMs === b?.durationMs
}

function normalizeGoalEventData(
  data: unknown,
  fallbackMessage?: string,
): Omit<Extract<UIMessage, { type: 'goal_event' }>, 'id' | 'type' | 'timestamp'> | null {
  if (!data || typeof data !== 'object') {
    const message = typeof fallbackMessage === 'string' ? fallbackMessage.trim() : ''
    return message ? { action: 'message', message } : null
  }

  const record = data as Record<string, unknown>
  const action = typeof record.action === 'string' && GOAL_EVENT_ACTIONS.has(record.action as GoalEventAction)
    ? record.action as GoalEventAction
    : 'message'
  const read = (key: string) =>
    typeof record[key] === 'string' && record[key].trim()
      ? record[key].trim()
      : undefined
  return {
    action,
    status: read('status'),
    objective: read('objective'),
    budget: read('budget'),
    elapsed: read('elapsed'),
    continuations: read('continuations'),
    message: read('message') ?? (typeof fallbackMessage === 'string' ? fallbackMessage.trim() : undefined),
  }
}

function applyGoalEventToActiveGoal(
  current: ActiveGoalState | null,
  event: Omit<Extract<UIMessage, { type: 'goal_event' }>, 'id' | 'type' | 'timestamp'>,
  updatedAt: number,
): ActiveGoalState | null {
  if (event.action === 'cleared') return null
  if (
    event.action === 'message' &&
    event.message &&
    /no (active )?goal/i.test(event.message)
  ) {
    return current
  }
  if (event.action === 'message') return current
  const baseGoal = event.action === 'created' || event.action === 'replaced' ? null : current

  return {
    action: event.action,
    status: event.status ?? (event.action === 'completed' ? 'complete' : baseGoal?.status),
    objective: event.objective ?? baseGoal?.objective,
    budget: event.budget ?? baseGoal?.budget,
    elapsed: event.elapsed ?? baseGoal?.elapsed,
    continuations: event.continuations ?? baseGoal?.continuations,
    message: event.message ?? baseGoal?.message,
    updatedAt,
  }
}

function deriveActiveGoalStateFromMessages(messages: UIMessage[]): {
  activeGoal: ActiveGoalState | null
  hasStateEvidence: boolean
} {
  let activeGoal: ActiveGoalState | null = null
  let hasStateEvidence = false
  for (const message of messages) {
    if (message.type !== 'goal_event') continue
    const explicitlyHasNoActiveGoal = message.action === 'message' &&
      Boolean(message.message && /no (active )?goal/i.test(message.message))
    if (message.action === 'message' && !explicitlyHasNoActiveGoal) continue
    hasStateEvidence = true
    activeGoal = explicitlyHasNoActiveGoal
      ? null
      : applyGoalEventToActiveGoal(activeGoal, message, message.timestamp)
  }
  return { activeGoal, hasStateEvidence }
}

function extractLocalCommandText(content: unknown): string | null {
  if (typeof content !== 'string') return null
  return content.trim() || null
}

function parseGoalCommandFromLocalCommand(content: unknown): { name: string; args: string } | null {
  const text = extractLocalCommandText(content)
  if (!text) return null
  const commandName = readXmlTag(text, 'command-name')
  if (!commandName) return null
  return {
    name: commandName.replace(/^\//, ''),
    args: readXmlTag(text, 'command-args') ?? '',
  }
}

function formatVisibleLocalCommand(command: { name: string; args: string }): string {
  const normalizedName = command.name.replace(/^\//, '')
  const args = command.args.trim()
  return `/${normalizedName}${args ? ` ${args}` : ''}`
}

function extractLocalCommandOutputText(content: unknown): string | null {
  const text = extractLocalCommandText(content)
  if (!text) return null
  return readXmlTag(text, 'local-command-stdout') ?? readXmlTag(text, 'local-command-stderr') ?? null
}

function isCompactLocalCommandOutput(output: string): boolean {
  return output.trim() === 'Compacted'
}

function extractTaskNotification(content: unknown): AgentTaskNotification | null {
  const xml = extractHistoryTextBlocks(content)
    .map((text) => extractTaskNotificationXml(text))
    .find((value): value is string => value !== null)
  if (!xml) return null

  const toolUseId = readXmlTag(xml, 'tool-use-id')
  const rawStatus = readXmlTag(xml, 'status')
  const status = rawStatus === 'killed' ? 'stopped' : rawStatus
  if (
    !toolUseId ||
    (status !== 'completed' && status !== 'failed' && status !== 'stopped')
  ) {
    return null
  }

  const taskId = readXmlTag(xml, 'task-id') || toolUseId
  const workflowRunId = readXmlTag(xml, 'workflow-run-id')
  const summary = readXmlTag(xml, 'summary')
  const result = readXmlTag(xml, 'result')
  const outputFile = readXmlTag(xml, 'output-file')
  return {
    taskId,
    toolUseId,
    status,
    ...(workflowRunId ? { workflowRunId } : {}),
    ...(summary ? { summary } : {}),
    ...(result ? { result } : {}),
    ...(outputFile ? { outputFile } : {}),
  }
}

function indexAgentTaskNotifications(
  notifications: AgentTaskNotification[],
  knownTasks: BackgroundTaskIdentity[],
): Record<string, AgentTaskNotification> {
  const ids = confirmedTaskIdsByTool([...knownTasks, ...notifications])
  const byTask = new Map<string, AgentTaskNotification>()
  for (const notification of notifications) {
    const taskId = notification.taskId === notification.toolUseId
      ? resolveLegacyTaskId(notification.toolUseId, ids)
      : notification.taskId
    if (!taskId) continue
    byTask.set(taskId, taskId === notification.taskId ? notification : { ...notification, taskId })
  }
  // Single-use tool cards still look up their notification by tool id.
  // With multiple tasks, only task-aware consumers can attribute a receipt.
  return Object.fromEntries(Array.from(byTask.values(), notification => [
    ids.get(notification.toolUseId) === null
      ? JSON.stringify([notification.toolUseId, notification.taskId])
      : notification.toolUseId,
    notification,
  ]))
}

function agentNotificationRecordFromList(
  notifications: AgentTaskNotification[],
  knownTasks: BackgroundTaskIdentity[] = [],
): Record<string, AgentTaskNotification> {
  const records = new Map<string, AgentTaskNotification>()
  const sorted = [...notifications].sort((a, b) => {
    const aTime = a.timestamp ? new Date(a.timestamp).getTime() : 0
    const bTime = b.timestamp ? new Date(b.timestamp).getTime() : 0
    return aTime - bTime
  })
  for (const notification of sorted) {
    if (notification.workflowRunId) {
      for (const [taskId, current] of records) {
        if (current.workflowRunId === notification.workflowRunId) {
          records.delete(taskId)
        }
      }
    }
    records.set(notification.taskId, notification)
  }
  return indexAgentTaskNotifications([...records.values()], knownTasks)
}

function backgroundTaskRecordFromNotifications(
  notifications: AgentTaskNotification[],
): Record<string, BackgroundAgentTask> {
  return [...notifications]
    .sort((a, b) => {
      const aTime = a.timestamp ? new Date(a.timestamp).getTime() : 0
      const bTime = b.timestamp ? new Date(b.timestamp).getTime() : 0
      return aTime - bTime
    })
    .reduce<Record<string, BackgroundAgentTask>>((tasks, notification) => {
      const parsedTimestamp = notification.timestamp
        ? new Date(notification.timestamp).getTime()
        : NaN
      const now = Number.isFinite(parsedTimestamp) ? parsedTimestamp : Date.now()
      if (notification.workflowRunId) {
        for (const [taskId, task] of Object.entries(tasks)) {
          if (task.workflowRunId === notification.workflowRunId) delete tasks[taskId]
        }
      }
      return upsertBackgroundAgentTask(tasks, {
        taskId: notification.taskId,
        toolUseId: notification.toolUseId,
        status: notification.status,
        workflowRunId: notification.workflowRunId,
        summary: notification.summary,
        result: notification.result,
        outputFile: notification.outputFile,
        usage: notification.usage,
      }, now)
    }, {})
}

export function mergeBackgroundAgentTaskRecords(
  current: Record<string, BackgroundAgentTask>,
  restored: Record<string, BackgroundAgentTask>,
): Record<string, BackgroundAgentTask> {
  const confirmedIds = confirmedTaskIdsByTool([...Object.values(current), ...Object.values(restored)])
  let initial = current
  for (const [toolUseId, taskId] of confirmedIds) {
    const alias = current[toolUseId]
    if (taskId !== null || alias?.taskId !== toolUseId || alias.toolUseId !== toolUseId) continue
    if (initial === current) initial = { ...current }
    delete initial[toolUseId]
  }
  return Object.values(restored).reduce(
    (tasks, restoredTask) => {
      const taskId = restoredTask.taskId === restoredTask.toolUseId
        ? resolveLegacyTaskId(restoredTask.toolUseId, confirmedIds)
        : restoredTask.taskId
      if (!taskId) return tasks
      const task = taskId === restoredTask.taskId ? restoredTask : { ...restoredTask, taskId }
      const existing =
        tasks[task.taskId] ??
        (task.workflowRunId
          ? Object.values(tasks).find(
            (candidate) => candidate.workflowRunId === task.workflowRunId,
          )
          : undefined) ??
        backgroundTaskAlias(tasks, task)
      const differentWorkflowAttempt = Boolean(
        existing &&
        task.workflowRunId &&
        existing.workflowRunId === task.workflowRunId &&
        existing.taskId !== task.taskId,
      )
      if (
        differentWorkflowAttempt &&
        existing &&
        task.updatedAt < existing.updatedAt
      ) {
        return tasks
      }
      if (
        existing?.status === 'running' &&
        task.status !== 'running' &&
        task.updatedAt < existing.startedAt
      ) {
        return tasks
      }
      if (
        differentWorkflowAttempt &&
        existing &&
        task.workflowRunId
      ) {
        const next = { ...tasks }
        for (const [taskId, candidate] of Object.entries(next)) {
          if (candidate.workflowRunId === task.workflowRunId) delete next[taskId]
        }
        return upsertBackgroundAgentTask(next, task, task.updatedAt)
      }
      return upsertBackgroundAgentTask(tasks, task, task.updatedAt)
    },
    initial,
  )
}

function mergeAgentTaskNotificationRecords(
  current: Record<string, AgentTaskNotification>,
  restored: Record<string, AgentTaskNotification>,
  backgroundTasks: Record<string, BackgroundAgentTask>,
): Record<string, AgentTaskNotification> {
  const candidates = [...Object.values(restored), ...Object.values(current)]
  if (!candidates.length) return current
  const tasks = Object.values(backgroundTasks)
  const survivingWorkflowTaskByRunId = new Map<string, string>()
  for (const task of tasks) {
    if (task.workflowRunId) {
      survivingWorkflowTaskByRunId.set(task.workflowRunId, task.taskId)
    }
  }
  const notifications = candidates.filter(notification =>
    !notification.workflowRunId ||
    !survivingWorkflowTaskByRunId.has(notification.workflowRunId) ||
    survivingWorkflowTaskByRunId.get(notification.workflowRunId) === notification.taskId)
  const merged = indexAgentTaskNotifications(notifications, tasks)
  for (const [key, notification] of Object.entries(merged)) {
    if (backgroundTasks[notification.taskId]?.status === 'running') delete merged[key]
  }
  return merged
}

export function mergeReconstructedRunActivity(
  current: {
    agentTaskNotifications: Record<string, AgentTaskNotification>
    backgroundAgentTasks: Record<string, BackgroundAgentTask>
  },
  restored: {
    agentTaskNotifications: Record<string, AgentTaskNotification>
    backgroundAgentTasks: Record<string, BackgroundAgentTask>
  },
  options: { preferCurrent?: boolean } = {},
): {
  agentTaskNotifications: Record<string, AgentTaskNotification>
  backgroundAgentTasks: Record<string, BackgroundAgentTask>
} {
  if (options.preferCurrent) {
    const backgroundAgentTasks = mergeBackgroundAgentTaskRecords(
      restored.backgroundAgentTasks,
      current.backgroundAgentTasks,
    )
    return {
      agentTaskNotifications: mergeAgentTaskNotificationRecords(
        current.agentTaskNotifications,
        restored.agentTaskNotifications,
        backgroundAgentTasks,
      ),
      backgroundAgentTasks,
    }
  }

  const agentTaskNotifications: Record<string, AgentTaskNotification> = {}
  for (const [key, notification] of Object.entries(restored.agentTaskNotifications)) {
    const runningTask = current.backgroundAgentTasks[notification.taskId] ??
      backgroundTaskAlias(current.backgroundAgentTasks, notification)
    const restoredAt = notification.timestamp
      ? Date.parse(notification.timestamp)
      : Number.NaN
    if (runningTask?.status === 'running' && (!Number.isFinite(restoredAt) || restoredAt < runningTask.startedAt)) {
      continue
    }
    agentTaskNotifications[key] = notification
  }

  const backgroundAgentTasks = mergeBackgroundAgentTaskRecords(
    current.backgroundAgentTasks,
    restored.backgroundAgentTasks,
  )
  return {
    agentTaskNotifications: mergeAgentTaskNotificationRecords(
      agentTaskNotifications,
      current.agentTaskNotifications,
      backgroundAgentTasks,
    ),
    backgroundAgentTasks,
  }
}

const BACKGROUND_SHELL_TOOL_NAMES = new Set(['Bash', 'PowerShell'])
const BACKGROUND_SHELL_RESULT_RE = /\bCommand (?:running in background|was manually backgrounded by user|exceeded[^\n]*?\band was moved to the background) with ID:\s*([A-Za-z0-9_-]+)/i

function transcriptTimestamp(timestamp: string): number {
  const parsed = new Date(timestamp).getTime()
  return Number.isFinite(parsed) ? parsed : Date.now()
}

function shellBackgroundTaskIdFromResult(
  content: unknown,
  toolUseResult: unknown,
  allowLegacyTextResult: boolean,
): string | undefined {
  const structured = readRecord(toolUseResult)
  if (structured) {
    return readNonEmptyString(structured, 'backgroundTaskId', 'background_task_id')
  }
  if (!allowLegacyTextResult) return undefined

  const text = extractHistoryTextBlocks(content).join('\n')
  return text.match(BACKGROUND_SHELL_RESULT_RE)?.[1]
}

function reconstructBackgroundShellTasks(
  messages: MessageEntry[],
): Record<string, BackgroundAgentTask> {
  const calls = indexHistoryToolCalls(messages)
  let tasks: Record<string, BackgroundAgentTask> = {}

  for (const [index, message] of messages.entries()) {
    if (
      (message.type !== 'user' && message.type !== 'tool_result') ||
      !Array.isArray(message.content)
    ) continue

    const results = (message.content as UserHistoryBlock[]).filter(block => block.type === 'tool_result')
    for (const block of results) {
      if (!block.tool_use_id || block.is_error) continue
      const issuer = message.sourceToolAssistantUUID
      const key = toolStreamKey(block.tool_use_id, issuer)
      // Bounded recovery splits one assistant into per-shell records.
      const call = issuer && !calls.has(key)
        ? calls.get(toolStreamKey(block.tool_use_id, `${issuer}:background:${block.tool_use_id}`))
        : calls.get(key)
      if (
        !call || call.index >= index ||
        call.parentToolUseId !== message.parentToolUseId ||
        call.block.original_tool_use_id !== block.original_tool_use_id
      ) continue
      const input = readRecord(call.block.input) ?? {}
      if (TASK_STOP_TOOL_NAMES.has(call.block.name ?? '')) {
        // A TaskStop leaves no task-notification behind, so its own result is
        // the only record that a restored shell stopped running.
        const structured = results.length === 1 ? readRecord(message.toolUseResult) : null
        const output = parseJsonRecord(block.content) ?? structured ?? {}
        const taskId = readNonEmptyString(output, 'task_id', 'taskId') ??
          readNonEmptyString(input, 'task_id', 'taskId', 'shell_id', 'shellId')
        if (!taskId || !tasks[taskId]) continue
        tasks = upsertBackgroundAgentTask(tasks, {
          taskId,
          status: 'stopped',
          summary: readNonEmptyString(output, 'message'),
        }, transcriptTimestamp(message.timestamp))
        continue
      }
      if (!BACKGROUND_SHELL_TOOL_NAMES.has(call.block.name ?? '')) continue
      if (results.length !== 1 && readRecord(message.toolUseResult)) continue
      const description = readNonEmptyString(input, 'description', 'command')
      if (!description) continue
      const taskId = shellBackgroundTaskIdFromResult(
        block.content,
        message.toolUseResult,
        input.run_in_background === true,
      )
      if (!taskId) continue

      tasks = upsertBackgroundAgentTask(tasks, {
        taskId,
        toolUseId: block.tool_use_id,
        status: 'running',
        description,
        taskType: 'local_bash',
        startedAt: transcriptTimestamp(messages[call.index]!.timestamp),
      }, transcriptTimestamp(message.timestamp))
    }
  }

  return tasks
}

/**
 * Project the activity owned by one transcript into the same state shape used
 * by a live session. Callers must pass the complete transcript for that run.
 */
export function reconstructRunActivityFromTranscript(
  messages: MessageEntry[],
  supplementalNotifications: AgentTaskNotification[] = [],
): {
  agentTaskNotifications: Record<string, AgentTaskNotification>
  backgroundAgentTasks: Record<string, BackgroundAgentTask>
} {
  const shellTasks = reconstructBackgroundShellTasks(messages)
  const timestamps = new Map<string, string>()
  const notifications = [
    ...collectAgentNotifications(messages, timestamps),
    ...supplementalNotifications,
  ].map(notification => {
    const timestamp = timestamps.get(notification.taskId)
    return timestamp && !notification.timestamp ? { ...notification, timestamp } : notification
  })
  const agentTaskNotifications = agentNotificationRecordFromList(notifications, Object.values(shellTasks))
  const backgroundAgentTasks = mergeBackgroundAgentTaskRecords(
    shellTasks,
    backgroundTaskRecordFromNotifications(Object.values(agentTaskNotifications)),
  )

  return {
    agentTaskNotifications: mergeAgentTaskNotificationRecords(agentTaskNotifications, {}, backgroundAgentTasks),
    backgroundAgentTasks,
  }
}

function reconcilePendingBackgroundTaskStopFailures(
  session: PerSessionState,
  backgroundAgentTasks: Record<string, BackgroundAgentTask>,
  messages: UIMessage[],
): Pick<
  PerSessionState,
  | 'messages'
  | 'pendingBackgroundTaskStopFailures'
  | 'stoppingBackgroundTaskIds'
  | 'historyMutationEpoch'
> {
  const pendingFailures = { ...session.pendingBackgroundTaskStopFailures }
  const hasPendingFailures = Object.keys(pendingFailures).length > 0
  const stoppingBackgroundTaskIds = { ...session.stoppingBackgroundTaskIds }
  let nextMessages = messages

  for (const [taskId, message] of Object.entries(pendingFailures)) {
    const task = backgroundAgentTasks[taskId]
    if (!task || task.status === 'running') {
      nextMessages = [
        ...nextMessages,
        {
          id: nextId(),
          type: 'error',
          message,
          code: 'STOP_BACKGROUND_TASK_FAILED',
          timestamp: Date.now(),
        },
      ]
    }
    delete pendingFailures[taskId]
    delete stoppingBackgroundTaskIds[taskId]
  }

  return {
    messages: nextMessages,
    pendingBackgroundTaskStopFailures: pendingFailures,
    stoppingBackgroundTaskIds,
    historyMutationEpoch: (session.historyMutationEpoch ?? 0) + (hasPendingFailures ? 1 : 0),
  }
}

function buildAbortedHistoryLoadUpdate(
  session: PerSessionState,
): Partial<PerSessionState> {
  const hasPendingStopFailures =
    Object.keys(session.pendingBackgroundTaskStopFailures ?? {}).length > 0
  return {
    ...(session.historyStatus === 'loading' ? { historyStatus: 'idle' as const } : {}),
    ...(hasPendingStopFailures
      ? reconcilePendingBackgroundTaskStopFailures(
          session,
          session.backgroundAgentTasks ?? {},
          session.messages,
        )
      : {}),
  }
}

const TEAMMATE_CONTENT_REGEX = /<teammate-message\s+teammate_id="([^"]+)"[^>]*>\n?([\s\S]*?)\n?<\/teammate-message>/g

export type VisibleTeammateMessage = { from: string; content: string }

/**
 * Teammate turns carry the sender in the tag; keeping it lets the transcript
 * attribute the message instead of rendering it as an anonymous user turn.
 */
export function extractVisibleTeammateMessages(text: string): VisibleTeammateMessage[] {
  const messages: VisibleTeammateMessage[] = []

  for (const match of text.matchAll(TEAMMATE_CONTENT_REGEX)) {
    const content = match[2]?.trim()
    if (!content) continue

    if (content.startsWith('{') && content.endsWith('}')) {
      try {
        const parsed = JSON.parse(content) as Record<string, unknown>
        if (typeof parsed.type === 'string' && AGENT_LIFECYCLE_TYPES.has(parsed.type)) {
          continue
        }
      } catch {
        // Keep non-JSON payloads that happen to look like JSON.
      }
    }

    messages.push({ from: match[1] ?? '', content })
  }

  return messages
}


function pushAssistantHistoryText(
  messages: UIMessage[],
  content: string,
  timestamp: number,
  model?: string,
  transcriptMessageId?: string,
  stableId?: string,
): void {
  if (!content.trim()) return

  const last = messages[messages.length - 1]
  const canMergeIntoLast =
    last?.type === 'assistant_text' &&
    (
      transcriptMessageId
        ? last.transcriptMessageId === transcriptMessageId
        : !last.transcriptMessageId
    )
  if (canMergeIntoLast) {
    last.content += content
    if (model && !last.model) last.model = model
    if (transcriptMessageId && !last.transcriptMessageId) {
      last.transcriptMessageId = transcriptMessageId
    }
    return
  }

  messages.push({
    id: stableId ?? nextId(),
    type: 'assistant_text',
    content,
    timestamp,
    ...(transcriptMessageId ? { transcriptMessageId } : {}),
    ...(model ? { model } : {}),
  })
}

/**
 * Joins a thinking block onto the one before it.
 *
 * Two granularities arrive under the same `thinking` message: stream fragments, which
 * must be concatenated raw to rebuild one thought, and finished blocks, which are
 * separate thoughts and need a break between them. Gluing the second kind produced
 * "plan the fix carefullythen run tests" — and the test that shipped with it copied
 * that string into its expectation, so the run-together words became the pinned
 * behaviour rather than the bug they were.
 *
 * Merging adjacent blocks into one bubble is deliberate (see the history-mapping
 * test); only the missing separator was not.
 */
export function joinThinkingContent(previous: string, next: string, nextIsWholeBlock: boolean): string {
  if (!nextIsWholeBlock) return previous + next
  if (!previous) return next
  return `${previous}\n\n${next}`
}

function pushAssistantHistoryThinking(
  messages: UIMessage[],
  id: string,
  content: string,
  timestamp: number,
): void {
  // 与流式路径（case 'thinking'）保持同等防护：纯空白块不产生空壳气泡。
  if (!content.trim()) return

  const last = messages[messages.length - 1]
  if (last?.type === 'thinking') {
    // 流式落盘的快照会让同一段思考在 jsonl 里以"整块重发"或"前缀增长"的
    // 形态重复出现，逐字相同直接丢弃，前缀包含则用更全的新块替换旧块。
    // 合并时保留首个块的确定性 id，保证轮询重映射时 React key 稳定。
    if (last.content === content) return
    if (content.startsWith(last.content)) {
      last.content = content
      return
    }
    last.content = joinThinkingContent(last.content, content, true)
    return
  }

  messages.push({ id, type: 'thinking', content, timestamp })
}

type HistoryMappingOptions = {
  includeTeammateMessages?: boolean
}

function buildModelContent(content: string, attachments?: AttachmentRef[]): string {
  const paths = attachments
    ?.map((attachment) => attachment.path)
    .filter((path): path is string => typeof path === 'string' && path.length > 0) ?? []
  const trimmed = content.trim()
  if (paths.length === 0) return trimmed
  const prefix = paths.map((path) => `@"${path}"`).join(' ')
  return `${prefix} ${trimmed || 'Please analyze the attached files.'}`.trim()
}

function getReferenceName(referencePath: string): string {
  const normalized = referencePath.replace(/\\/g, '/').replace(/\/+$/, '')
  const name = normalized.split('/').filter(Boolean).pop()
  return name || referencePath
}

export function extractLeadingFileReferences(text: string): {
  content: string
  attachments?: UIAttachment[]
  modelContent?: string
} {
  const attachments: UIAttachment[] = []
  let remaining = text

  while (true) {
    const match = remaining.match(/^@"([^"]+)"\s*/)
    if (!match?.[1]) break

    attachments.push({
      type: isInlineImagePath(match[1]) ? 'image' : 'file',
      name: getReferenceName(match[1]),
      path: match[1],
    })
    remaining = remaining.slice(match[0].length)
  }

  if (attachments.length === 0) {
    return { content: text }
  }

  return {
    content: remaining.trimStart(),
    attachments,
    modelContent: text,
  }
}

type WorkspaceReferenceHistoryDisplay = {
  content: string
  attachments: UIAttachment[]
}

function parseWorkspaceReferenceLocation(location: string): {
  path: string
  lineStart?: number
  lineEnd?: number
  diffSide?: 'old' | 'new'
} {
  const match = location.match(/^(.*?)(?::(old|new))?:L(\d+)(?:-L(\d+))?$/)
  if (!match?.[1] || !match[3]) return { path: location }

  const lineStart = Number(match[3])
  const lineEnd = Number(match[4] ?? match[3])
  return {
    path: match[1],
    lineStart,
    lineEnd,
    ...(match[2] === 'old' || match[2] === 'new' ? { diffSide: match[2] } : {}),
  }
}

function parseWorkspaceReferenceHistoryPrompt(text: string): WorkspaceReferenceHistoryDisplay | null {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  if (lines[0]?.trim() !== 'Referenced workspace context:') return null

  const attachments: UIAttachment[] = []
  let index = 1
  const isLocationHeader = (line: string) => /^@".+":$/.test(line.trim())

  while (index < lines.length) {
    const header = lines[index]?.trim() ?? ''
    const locationMatch = header.match(/^@"(.+)":$/)
    if (!locationMatch?.[1]) break

    const location = parseWorkspaceReferenceLocation(locationMatch[1])
    index += 1

    let note: string | undefined
    if (lines[index]?.trimStart().startsWith('Comment:')) {
      const noteLines = [lines[index]!.trimStart().slice('Comment:'.length).trimStart()]
      index += 1
      while (
        index < lines.length &&
        lines[index]!.trim() !== '' &&
        !/^`{3,}/.test(lines[index]!.trim()) &&
        !isLocationHeader(lines[index]!)
      ) {
        noteLines.push(lines[index]!)
        index += 1
      }
      note = noteLines.join('\n').trim() || undefined
    }

    let quote: string | undefined
    const fenceMatch = lines[index]?.trim().match(/^(`{3,})[^`]*$/)
    if (fenceMatch?.[1]) {
      const fence = fenceMatch[1]
      index += 1
      const quoteLines: string[] = []
      while (index < lines.length && lines[index]?.trim() !== fence) {
        quoteLines.push(lines[index]!)
        index += 1
      }
      if (index >= lines.length) return null
      index += 1
      quote = quoteLines.join('\n').trim() || undefined
    }

    attachments.push({
      type: 'file',
      name: getReferenceName(location.path),
      path: location.path,
      ...(location.lineStart ? { lineStart: location.lineStart } : {}),
      ...(location.lineEnd ? { lineEnd: location.lineEnd } : {}),
      ...(location.diffSide ? { diffSide: location.diffSide } : {}),
      ...(note ? { note } : {}),
      ...(quote ? { quote } : {}),
    })
  }

  if (attachments.length === 0) return null
  while (lines[index]?.trim() === '') index += 1
  return {
    content: lines.slice(index).join('\n').trim(),
    attachments,
  }
}

export function pathsReferToSameFile(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false
  const normalizedLeft = left.replace(/\\/g, '/').replace(/^\.\//, '')
  const normalizedRight = right.replace(/\\/g, '/').replace(/^\.\//, '')
  return (
    normalizedLeft === normalizedRight ||
    normalizedLeft.endsWith(`/${normalizedRight}`) ||
    normalizedRight.endsWith(`/${normalizedLeft}`)
  )
}

type RestoredUserDisplay = {
  sessionReferences?: Array<{ sessionId: string }>
  content: string
  attachments?: UIAttachment[]
  modelContent?: string
  commandInput?: string
  selectedCommand?: PromptCommandSelection
}

function commandAttachments(materials: PromptCommandMaterials | undefined): UIAttachment[] {
  const files: UIAttachment[] = (materials?.attachments ?? []).map(file => ({
    ...file, name: file.name || attachmentName(file.path),
  }))
  if (!materials?.context) return files
  const references: UIAttachment[] = []
  for (const reference of parsePromptCommandContext(materials.context) ?? []) {
    if ('sourceRole' in reference) {
      references.push({
        type: 'file', referenceKind: 'chat-selection', ...reference,
        name: reference.sourceRole === 'assistant' ? t('chat.assistantMessageReference') : t('chat.userMessageReference'),
      })
      continue
    }
    // A quoted location identifies text. Only a separately selected file can
    // supply an upload path, even if two projects contain the same filename.
    const { path: referencePath, ...range } = parseWorkspaceReferenceLocation(reference.location)
    const candidates = files.filter(file => file.type === 'file' && !file.isDirectory &&
      pathsReferToSameFile(file.path, referencePath))
    const file = candidates.length === 1 ? candidates[0] : candidates.find(item => item.path === referencePath)
    if (file) files.splice(files.indexOf(file), 1)
    references.push({
      type: 'file', name: getReferenceName(referencePath), ...file, referencePath, ...range,
      note: reference.note, quote: reference.quote,
    })
  }
  return [...files, ...references]
}

function commandHistoryDisplay(msg: Pick<MessageEntry, 'content' | 'selectedCommand' | 'commandMaterials' |
  'sessionReferences' | 'collaboration' | 'scheduledTask' | 'isSidechain' | 'parentToolUseId' | 'bodyTruncated'>): RestoredUserDisplay | undefined {
  const command = getCommandMetadata(msg.content, splitSessionReferenceContext)
  if (!command) return
  const selection = !msg.collaboration && !msg.scheduledTask && !msg.isSidechain && !msg.parentToolUseId && !msg.bodyTruncated
    ? readStoredPromptCommand(msg.content, msg) : undefined
  const attachments = commandAttachments(selection?.commandMaterials)
  if (Array.isArray(msg.content)) {
    for (const block of msg.content as UserHistoryBlock[]) {
      if (block?.type === 'image') attachments.push(normalizeHistoryImageAttachment(block))
      if (block?.type === 'file') attachments.push({ type: 'file', name: block.name || 'file' })
    }
  }
  // Nested references belong to the edit draft, not the session's read grants.
  const references = normalizeSessionReferences(msg.sessionReferences ?? command.sessionReferences)
  return {
    content: command.displayText, commandInput: command.displayText, modelContent: command.rawText,
    ...(selection && { selectedCommand: selection.selectedCommand }),
    ...(attachments.length && { attachments }),
    ...(references.length && { sessionReferences: references }),
  }
}

export function extractRestoredUserDisplay(text: string): RestoredUserDisplay {
  // The Agent Team switch prefixes an instruction block the user never typed.
  const teamRequest = stripAgentTeamRequest(text)
  if (teamRequest.requested) {
    return { ...extractRestoredUserDisplay(teamRequest.content), modelContent: text }
  }
  const referenceContext = splitSessionReferenceContext(text)
  if (referenceContext.sessionReferences.length) {
    return { ...extractRestoredUserDisplay(referenceContext.content), sessionReferences: referenceContext.sessionReferences, modelContent: text }
  }
  const leading = extractLeadingFileReferences(text)
  const workspace = parseWorkspaceReferenceHistoryPrompt(leading.content)
  if (!workspace) return leading

  const unmatchedLeading = [...(leading.attachments ?? [])]
  for (const attachment of workspace.attachments) {
    const matchingIndex = unmatchedLeading.findIndex((candidate) =>
      pathsReferToSameFile(candidate.path, attachment.path),
    )
    if (matchingIndex >= 0) unmatchedLeading.splice(matchingIndex, 1)
  }

  const attachments = [...unmatchedLeading, ...workspace.attachments]
  return {
    content: workspace.content,
    attachments: attachments.length > 0 ? attachments : undefined,
    modelContent: text,
  }
}

// ConversationService stores data-only files as `${randomUUID()}-${sanitizedName}`
// and omits successfully inlined images from the replayed text content.
const MATERIALIZED_UPLOAD_NAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-(.+)$/i
const IMAGE_ONLY_REPLAY_FALLBACK = 'Please analyze the attached image.'

function replayAttachmentMatchesCurrent(
  replayAttachment: UIAttachment,
  currentAttachment: UIAttachment,
): boolean {
  if (pathsReferToSameFile(replayAttachment.path, currentAttachment.path)) return true
  if (currentAttachment.path || !replayAttachment.path) return false

  const replayName = getReferenceName(replayAttachment.path)
  const materializedName = replayName.match(MATERIALIZED_UPLOAD_NAME_RE)?.[1]
  if (!materializedName) return false

  if (!currentAttachment.name) return false
  if (materializedName === uploadName(currentAttachment)) return true
  return !!replayAttachment.mimeType && replayAttachment.type === 'image' &&
    isInlineImageAttachment(currentAttachment) && materializedName === imageUpload(currentAttachment, replayAttachment.mimeType).name
}

function replayAttachmentsMatchCurrent(
  replayAttachments: UIAttachment[],
  currentAttachments: UIAttachment[],
  matches = replayAttachmentMatchesCurrent,
): boolean {
  if (currentAttachments.length === 0) return false

  const unmatchedCurrent = new Set(currentAttachments.map((_, index) => index))
  for (const replayAttachment of replayAttachments) {
    const matchingIndex = currentAttachments.findIndex((currentAttachment, index) =>
      unmatchedCurrent.has(index) && matches(replayAttachment, currentAttachment),
    )
    if (matchingIndex < 0) return false
    unmatchedCurrent.delete(matchingIndex)
  }

  return [...unmatchedCurrent].every((index) =>
    isInlineImageAttachment(currentAttachments[index]!),
  )
}

// The server-side replay normalizes whitespace that the optimistic bubble
// keeps verbatim: `readXmlTag` trims <command-args> and
// formatCommandDisplayText re-joins name + args with a single space, so
// `/ego-browser␣␣https://…` replays as `/ego-browser https://…`. HTML
// collapses the extra space anyway, so a literal comparison would append a
// visually identical duplicate bubble. Compare with whitespace runs collapsed.
function collapseWhitespaceRuns(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function sameCommandAttachment(recorded: UIAttachment, current: UIAttachment) {
  if (recorded.type !== current.type || !!recorded.isDirectory !== !!current.isDirectory ||
      recorded.referenceKind !== current.referenceKind || recorded.sourceRole !== current.sourceRole ||
      recorded.lineStart !== current.lineStart ||
      (recorded.lineEnd ?? recorded.lineStart) !== (current.lineEnd ?? current.lineStart) ||
      recorded.diffSide !== current.diffSide || recorded.quote !== current.quote || recorded.note !== current.note) return false
  if (recorded.path || current.path) return replayAttachmentMatchesCurrent(recorded, current)
  return recorded.referencePath === current.referencePath
}

function replayMatchesCurrentUserMessage(
  message: RestoredUserDisplay,
  replayDisplay: RestoredUserDisplay,
  replayModelContent: string,
): boolean {
  if (replayDisplay.selectedCommand) {
    const selected = message.selectedCommand
    const recorded = replayDisplay.attachments ?? []
    const current = message.attachments ?? []
    if (!selected || selected.kind !== replayDisplay.selectedCommand.kind ||
        selected.name !== replayDisplay.selectedCommand.name ||
        !samePromptReferences(message.sessionReferences, replayDisplay.sessionReferences) ||
        current.length !== recorded.length ||
        (current.length && !replayAttachmentsMatchCurrent(recorded, current, sameCommandAttachment))) return false
  }
  const storedModelContent = optimisticPromptBody(message).trim()
  // History can hydrate a guide before its delayed replay arrives. It retains
  // the image source/resize notes in modelContent, whereas replay comparison
  // already strips them. Normalize both sides without changing the stored
  // prompt or its attachments.
  const currentModelContent = stripGeneratedImageMetadataLines(storedModelContent) || storedModelContent
  if (currentModelContent === replayModelContent) return true
  if (
    collapseWhitespaceRuns(currentModelContent) === collapseWhitespaceRuns(replayModelContent)
  ) {
    return true
  }

  const currentAttachments = message.attachments ?? []
  if (
    message.content.trim() === '' &&
    replayDisplay.content.trim() === IMAGE_ONLY_REPLAY_FALLBACK &&
    !replayDisplay.attachments?.length &&
    currentAttachments.length > 0 &&
    currentAttachments.every(isInlineImageAttachment)
  ) {
    return true
  }

  const currentDisplay = extractRestoredUserDisplay(currentModelContent)
  if (
    collapseWhitespaceRuns(currentDisplay.content) !== collapseWhitespaceRuns(replayDisplay.content)
  ) {
    return false
  }

  return replayAttachmentsMatchCurrent(
    replayDisplay.attachments ?? [],
    currentAttachments,
  )
}

function matchesFirstDraftAttachment(file: UIAttachment, original: UIAttachment, sessionId: string): boolean {
  if (file.data && original.data && file.data !== original.data) return false
  if (original.path) return pathsReferToSameFile(file.path, original.path)
  if (!file.path) return file.type === original.type && file.name === original.name
  const parts = file.path.split(/[\\/]/)
  return parts.at(-3) === 'uploads' && parts.at(-2) === sessionId &&
    replayAttachmentMatchesCurrent(file, original)
}

/** Keep the original connection through the last native write before sending. */
export async function commitFirstDraft(
  workspace: PhoneWorkspace,
  sessionId: string,
  controller: AbortController,
): Promise<'ready' | 'storage' | 'canceled'> {
  const owner = connectionSignal()
  const unsubscribe = wsManager.onConnectionState(sessionId, state => {
    if (state !== 'connected') controller.abort()
  })
  try {
    const saved = await workspace.flushDrafts(controller.signal)
    if (controller.signal.aborted || owner.aborted || workspace !== getPhoneWorkspace()) return 'canceled'
    return saved ? 'ready' : 'storage'
  } catch {
    return 'canceled'
  } finally {
    unsubscribe()
  }
}

/** A recovered first turn may be edited again, but is never submitted by recovery. */
export function reconcileFirstDraft(
  workspace: PhoneWorkspace,
  sessionId: string,
  session: Pick<PerSessionState, 'messages' | 'historyStatus' | 'connectionSnapshotReady' | 'chatState' | 'historyPage' | 'isPreparingTurn'>,
) {
  const draft = workspace.getPendingFirstDraft(sessionId)
  if (!draft || session.isPreparingTurn) return
  const recovered = workspace.isRecoveredDraft(draft)
  const submitted = typeof draft.pendingFirstSend === 'string' ? draft.pendingFirstSend : draft.input
  const { payload, displayAttachments } = composerMessageAttachments(
    draft.attachments, draft.workspaceReferences, draft.selectedCommand,
  )
  const modelContent = buildModelContent(submitted, payload)
  // History projects paths and annotated context as files, while the live
  // bubble keeps relative labels and display-only selections.
  const references = extractRestoredUserDisplay(modelContent).attachments ?? []
  const uploads = mapQueuedDisplayAttachments(payload.filter(file => !file.path)) ?? []
  const attachments = [...uploads, ...references]
  const visible = mapQueuedDisplayAttachments(displayAttachments) ?? []
  const imageCount = payload.filter(isInlineImageAttachment).length
  const message = { content: draft.input, modelContent, attachments }
  for (const row of session.messages) {
    if (row.type !== 'user_text' || row.scheduledTask || row.collaboration || row.teammateFrom) continue
    if (row.pending || row.optimisticQueued || row.awaitingReplay) return
    if (draft.pendingFirstUuid) {
      if (row.transcriptMessageId === draft.pendingFirstUuid) return workspace.finishFirstDraft(sessionId)
      continue
    }
    // Durable and restored drafts need a server UUID. A peer's same-text
    // replay can reuse the local optimistic bubble before history loads.
    if (recovered || workspace.durableDrafts) continue
    // Live receipts keep the optimistic bubble. Only history turns mentions into attachments.
    const originalDisplay = row.content.trim() === draft.input.trim() &&
      (row.attachments?.length ?? 0) === visible.length &&
      (row.modelContent === message.modelContent || (imageCount > 0 && row.modelContent &&
        stripGeneratedImageMetadataLines(row.modelContent, imageCount) === message.modelContent))
    const expected = originalDisplay ? visible : attachments
    if (row.attachments === undefined) {
      // Older text-only echoes omit inlined images, but never disk references.
      if (expected.some(file => file.path || !isInlineImageAttachment(file))) continue
    } else {
      if (row.attachments.length !== expected.length) continue
      if (expected.length && !replayAttachmentsMatchCurrent(row.attachments, expected,
        (file, original) => matchesFirstDraftAttachment(file, original, sessionId))) continue
    }
    const uploadOnly = !draft.input.trim() && row.attachments?.length && attachmentOnlyPlaceholder(row.content.trim())
    if (uploadOnly || row.content.trim() === draft.input.trim() || replayMatchesCurrentUserMessage(message, row, row.modelContent ?? row.content)) {
      workspace.finishFirstDraft(sessionId)
      return
    }
  }
  if (session.historyStatus !== 'ready' || session.historyPage?.historyComplete === false ||
      !session.connectionSnapshotReady || session.chatState !== 'idle') return
  if (!draft.pendingFirstUuid && !workspace.getSessionDraft(sessionId)) return workspace.restoreFirstDraft(sessionId)
  if (workspace !== getPhoneWorkspace()) return
  // Preserve the newer editor and retain the UUID for a late receipt.
  const mentions = draft.mentions ?? []
  const item: Omit<QueuedUserMessage, 'id' | 'createdAt'> = {
    paused: true, firstSend: true, delivery: 'uncertain', interruptedCli: draft.pendingFirstUuid,
    content: submitted, displayContent: draft.input, attachments: payload, displayAttachments,
    sessionReferences: getSessionReferences(draft.input, mentions),
    ...(draft.selectedCommand && { selectedCommand: draft.selectedCommand }),
  }
  useChatStore.getState().queueUserMessage(sessionId, {
    ...item, composer: { text: draft.input, mentions, prefix: legacyQueuedPrefix(item) },
  })
}

export function appendReplayedUserMessage(
  messages: UIMessage[],
  content: string,
  timestamp: number,
  sessionReferences?: Array<{ sessionId: string }>,
  collaboration?: { sourceSessionId: string; messageId?: string },
  scheduledTask?: ScheduledTaskTrigger,
  transcriptMessageId?: string,
  /** An explicit null records a known mismatch and disables text fallback. */
  receiptId?: string | null,
  expertise?: ExpertiseSelection,
  promptCommand?: Extract<ServerMessage, { type: 'user_message_replay' }>['promptCommand'],
): UIMessage[] {
  if (transcriptMessageId && messages.some(message =>
    message.type === 'user_text' && message.transcriptMessageId === transcriptMessageId)) return messages
  if (validScheduledTaskTrigger(scheduledTask)) {
    if (messages.some(message => message.type === 'user_text' && message.scheduledTask?.runId === scheduledTask.runId)) return messages
    return [...messages, { id: `scheduled-run-${scheduledTask.runId}`, type: 'user_text', content, timestamp, scheduledTask }]
  }
  // The replayed text carries server-appended image-metadata lines that the
  // optimistic message never had. Normalize them away (same as the history
  // mapping) so the dedupe below can match the already-rendered message instead
  // of appending the raw prompt — paths and all — as a duplicate bubble.
  const replay = promptCommand && transcriptMessageId && !collaboration
    ? commandHistoryDisplay({ ...promptCommand, content: promptCommand.xml }) : undefined
  const command = replay?.selectedCommand && replay.content === content &&
    samePromptReferences(sessionReferences, replay.sessionReferences) ? replay : undefined
  const sanitized = command ? content : stripGeneratedImageMetadataLines(content) || content.trim()
  const parsed = command ?? extractRestoredUserDisplay(sanitized)
  const references = normalizeSessionReferences(sessionReferences ?? parsed.sessionReferences)
  const displayContent = parsed.content.trim()
  const modelContent = command?.commandInput ?? parsed.modelContent ?? sanitized
  const currentTurnUserIndex = receiptId === undefined
    ? findCurrentTurnUserMessageIndex(messages, modelContent, parsed, transcriptMessageId)
    : messages.findIndex(message => message.id === receiptId && message.type === 'user_text' && (message.optimisticQueued || message.awaitingReplay))
  if (currentTurnUserIndex < 0 && !displayContent && !parsed.attachments?.length) return messages
  if (currentTurnUserIndex >= 0) {
    const optimisticMessage = messages[currentTurnUserIndex]
    // A text-only echo can be deduplicated, but replacing the row would
    // lose its expected UUID before the identified replay arrives.
    if (!receiptId && !transcriptMessageId && optimisticMessage && expectedReplayIds.has(optimisticMessage)) return messages
    if (optimisticMessage?.type === 'user_text' &&
        (optimisticMessage.optimisticQueued || optimisticMessage.awaitingReplay ||
          (transcriptMessageId && !optimisticMessage.transcriptMessageId))) {
      const { optimisticQueued: _optimisticQueued, awaitingReplay: _awaitingReplay, ...confirmedMessage } = optimisticMessage
      const imageCount = confirmedMessage.attachments?.filter(isInlineImageAttachment).length
      if (command) {
        confirmedMessage.commandInput = command.commandInput
        confirmedMessage.modelContent = command.modelContent
        confirmedMessage.selectedCommand = command.selectedCommand
        if (!confirmedMessage.attachments?.length) confirmedMessage.attachments = command.attachments
        if (!confirmedMessage.sessionReferences?.length && references.length) confirmedMessage.sessionReferences = references
      } else if (transcriptMessageId && imageCount && !collaboration) {
        const replay = content.replace(/\r\n?/g, '\n').trim()
        const body = stripGeneratedImageMetadataLines(replay, imageCount)
        if (body !== replay || body === IMAGE_ONLY_REPLAY_FALLBACK) {
          const context = splitSessionReferenceContext(body)
          confirmedMessage.modelContent = context.sessionReferences.length ? context.content + replay.slice(body.length) : replay
        }
      }
      return [
        ...messages.slice(0, currentTurnUserIndex),
        { ...confirmedMessage, ...(transcriptMessageId && { transcriptMessageId }), ...expertiseSnapshot(expertise) },
        ...messages.slice(currentTurnUserIndex + 1),
      ]
    }
    if (!transcriptMessageId || optimisticMessage?.type !== 'user_text' || !optimisticMessage.transcriptMessageId) return messages
  }

  return [
    ...messages,
    {
      id: nextId(),
      type: 'user_text',
      content: displayContent,
      ...(transcriptMessageId && { transcriptMessageId }),
      ...(references.length ? { sessionReferences: references } : {}),
      ...(collaboration ? { collaboration } : {}),
      ...expertiseSnapshot(expertise),
      ...(parsed.modelContent ? { modelContent: parsed.modelContent } : {}),
      ...(parsed.attachments ? { attachments: parsed.attachments } : {}),
      ...(command && { commandInput: command.commandInput, selectedCommand: command.selectedCommand }),
      timestamp,
    },
  ]
}

// An ambiguous write keeps the draft paused until a receipt proves that
// the original frame was consumed. Preserve its display, files and wire ID.
function appendReceivedQueueRow(messages: UIMessage[], item: QueuedUserMessage, inputId: string, uuid?: string) {
  if (messages.some(row => row.type === 'user_text' &&
    (row.id === inputId || (uuid && row.transcriptMessageId === uuid)))) return messages
  const next = appendOptimisticQueuedUserMessage(messages, item, item.createdAt, inputId)
  if (uuid && next !== messages) expectedReplayIds.set(next[next.length - 1]!, uuid)
  return next
}

function appendOptimisticQueuedUserMessage(
  messages: UIMessage[],
  message: QueuedUserMessage,
  timestamp: number,
  guideId?: string,
): UIMessage[] {
  const displayContent = message.displayContent.trim()
  const modelContent = message.content.trim()
  const attachments = mapQueuedDisplayAttachments(message.displayAttachments ?? message.attachments)
  if (!displayContent && !attachments) return messages

  return [
    ...messages,
    {
      id: guideId ?? nextId(),
      type: 'user_text',
      content: displayContent,
      ...(message.sessionReferences?.length ? { sessionReferences: message.sessionReferences } : {}),
      ...(message.expertise && { expertise: message.expertise }),
      ...(message.selectedCommand && { selectedCommand: message.selectedCommand }),
      ...(modelContent && modelContent !== displayContent ? { modelContent } : {}),
      ...(attachments ? { attachments } : {}),
      timestamp,
      optimisticQueued: true,
    },
  ]
}

function mapQueuedDisplayAttachments(attachments?: AttachmentRef[]): UIAttachment[] | undefined {
  if (!attachments?.length) return undefined
  return attachments.map((attachment) => ({
    type: attachment.type,
    name: attachment.name || attachment.path || attachment.mimeType || attachment.type,
    path: attachment.path,
    data: attachment.data,
    mimeType: attachment.mimeType,
    isDirectory: attachment.isDirectory,
    lineStart: attachment.lineStart,
    lineEnd: attachment.lineEnd,
    diffSide: attachment.diffSide,
    hunkId: attachment.hunkId,
    note: attachment.note,
    quote: attachment.quote,
    referenceKind: attachment.referenceKind,
    sourceRole: attachment.sourceRole,
    referencePath: attachment.referencePath,
    selectionNumber: attachment.selectionNumber,
  }))
}

function findCurrentTurnUserMessageIndex(
  messages: UIMessage[],
  modelContent: string,
  replayDisplay: RestoredUserDisplay,
  transcriptMessageId?: string,
): number {
  const canMatchByText = (message: UIMessage) => !transcriptMessageId ||
    (!expectedReplayIds.has(message) && !previousCliReplayIds.get(message)?.has(transcriptMessageId))
  // Guides are rendered before the CLI consumes them. The initial prompt's
  // ACK can arrive after several guides, so match outstanding input in send
  // order (including identical prompts), bounded by the current user turn.
  let turnStart = 0
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.type === 'user_text' && !message.optimisticQueued) {
      turnStart = index
      break
    }
  }
  for (let index = turnStart; index < messages.length; index += 1) {
    const message = messages[index]
    if (
      message?.type === 'user_text' &&
      (message.awaitingReplay || message.optimisticQueued) &&
      canMatchByText(message) &&
      replayMatchesCurrentUserMessage(message, replayDisplay, modelContent)
    ) return index
  }
  const current = messages[turnStart]
  if (
    current?.type === 'user_text' &&
    canMatchByText(current) &&
    replayMatchesCurrentUserMessage(current, replayDisplay, modelContent)
  ) return turnStart
  return -1
}

// Older queue items and question replies lack a composer document. Keep
// only recognized protocol context. A display label cannot identify a pill.
function legacyQueuedPrefix({ content, displayContent }: Pick<QueuedUserMessage, 'content' | 'displayContent'>): string {
  if (content === displayContent) return ''
  if (content === ASK_USER_QUESTION_CLARIFY_WITH_QUESTIONS_PREFIX + displayContent) {
    return ASK_USER_QUESTION_CLARIFY_WITH_QUESTIONS_PREFIX
  }
  const answer = ASK_USER_QUESTION_EXPIRED_ANSWER_PREFIX + '\n\n'
  if (content.startsWith(answer) && !displayContent.startsWith(answer)) return answer

  const team = withAgentTeamRequest('')
  const teamPrefix = !displayContent.startsWith(team) && (content === team || content.startsWith(team + '\n\n'))
    ? team + '\n\n' : ''
  const prompt = content.slice(teamPrefix.length).replace(/\r\n?/g, '\n').trim()
  const workspace = parseWorkspaceReferenceHistoryPrompt(prompt)
  if (!workspace || displayContent.startsWith('Referenced workspace context:')) return teamPrefix
  return teamPrefix + prompt.slice(0, prompt.length - workspace.content.length).trimEnd() + '\n\n'
}

/**
 * Reconstruct agentTaskNotifications from history.
 *
 * During a live session, background agents report completion via system_notification
 * events (task_notification). These are NOT persisted in JSONL history. On reload,
 * we reconstruct them by correlating Agent tool_use names with <teammate-message>
 * teammate_ids found in subsequent user messages.
 */
export function reconstructAgentNotifications(messages: MessageEntry[]): Record<string, AgentTaskNotification> {
  return agentNotificationRecordFromList(collectAgentNotifications(messages))
}

function collectAgentNotifications(messages: MessageEntry[], timestamps?: Map<string, string>): AgentTaskNotification[] {
  const taskNotifications: AgentTaskNotification[] = []
  for (const message of messages) {
    if (message.type !== 'user') continue
    const notification = extractTaskNotification(message.content)
    if (!notification) continue
    timestamps?.set(notification.taskId, message.timestamp)
    taskNotifications.push(notification)
  }

  // Step 1: Collect Agent tool_use blocks → map agent name to toolUseId
  const agentNameToToolUseId = new Map<string, string>()

  for (const msg of messages) {
    if ((msg.type === 'assistant' || msg.type === 'tool_use') && Array.isArray(msg.content)) {
      for (const block of msg.content as AssistantHistoryBlock[]) {
        if (block.type === 'tool_use' && block.name === 'Agent' && block.id) {
          const input = block.input as Record<string, unknown> | undefined
          const name = input?.name as string | undefined
          // Keep first toolUseId per name (consistent with first-wins for teammateContent)
          if (name && !agentNameToToolUseId.has(name)) agentNameToToolUseId.set(name, block.id)
        }
      }
    }
  }

  if (agentNameToToolUseId.size === 0) {
    return taskNotifications
  }

  // Step 2: Extract <teammate-message> content by teammate_id
  // Skip lifecycle messages (shutdown_approved, idle_notification, etc.)
  // which overwrite actual review content if stored later in history
  const teammateContent = new Map<string, string>()
  for (const msg of messages) {
    if (msg.type !== 'user') continue
    const text = typeof msg.content === 'string'
      ? msg.content
      : Array.isArray(msg.content)
        ? (msg.content as Array<{ type?: string; text?: string }>).filter((b) => b.type === 'text' && b.text).map((b) => b.text).join('\n')
        : ''
    if (!text.includes('<teammate-message')) continue
    for (const match of text.matchAll(TEAMMATE_CONTENT_REGEX)) {
      if (match[1] && match[2]) {
        const content = match[2].trim()
        // Skip lifecycle JSON messages (shutdown, idle, terminated notifications)
        if (content.startsWith('{') && content.endsWith('}')) {
          try {
            const parsed = JSON.parse(content) as Record<string, unknown>
            if (typeof parsed.type === 'string' && AGENT_LIFECYCLE_TYPES.has(parsed.type)) continue
          } catch { /* not JSON, keep it */ }
        }
        // Only store the first meaningful content per teammate (avoid overwrite by later lifecycle msgs)
        if (!teammateContent.has(match[1])) {
          teammateContent.set(match[1], content)
        }
      }
    }
  }

  // Step 3: Correlate and build notifications
  const notifications: Record<string, AgentTaskNotification> = {}
  for (const [name, toolUseId] of agentNameToToolUseId) {
    const content = teammateContent.get(name)
    if (content) {
      notifications[toolUseId] = {
        taskId: toolUseId,
        toolUseId,
        status: 'completed',
        summary: content,
      }
    }
  }

  return [...Object.values(notifications), ...taskNotifications]
}

export function mapHistoryMessagesToUiMessages(
  messages: MessageEntry[],
  options?: HistoryMappingOptions,
): UIMessage[] {
  const includeTeammateMessages = options?.includeTeammateMessages === true
  const uiMessages: UIMessage[] = []
  const memoryReceiptIds = new Set<string>()
  const calls = indexHistoryToolCalls(messages)
  let pendingGoalCommand: { name: string; args: string } | null = null

  for (const [messageIndex, msg] of messages.entries()) {
    // A task notification is a system-injected prompt: the background task
    // cards already stand for it. What the assistant does in the turn that
    // answers it (thinking, text, tool calls) is ordinary transcript content
    // and stays visible.
    if (msg.type === 'user' && isTaskNotificationContent(msg.content)) continue
    if (msg.type === 'user') {
      const command = commandHistoryDisplay(msg)
      if (command) {
        uiMessages.push({
          id: msg.id || nextId(),
          type: 'user_text',
          ...command,
          ...(msg.collaboration ? { collaboration: msg.collaboration } : {}),
          ...(validScheduledTaskTrigger(msg.scheduledTask) ? { scheduledTask: msg.scheduledTask } : {}),
          ...expertiseSnapshot(msg.expertise),
          ...(msg.id ? { transcriptMessageId: msg.id } : {}),
          timestamp: new Date(msg.timestamp).getTime(),
        })
        continue
      }
      if (shouldHideCommandMetadataContent(msg.content, splitSessionReferenceContext)) {
        continue
      }
    }

    const timestamp = new Date(msg.timestamp).getTime()
    if (
      msg.type === 'system' &&
      msg.content && typeof msg.content === 'object' &&
      (msg.content as { subtype?: unknown }).subtype === 'generation_stopped'
    ) {
      uiMessages.push({
        id: msg.id || nextId(),
        type: 'system',
        content: t('chat.generationStopped'),
        generationStopped: true,
        ...(msg.id ? { transcriptMessageId: msg.id } : {}),
        timestamp,
      })
      continue
    }
    if (
      msg.type === 'system' &&
      msg.content && typeof msg.content === 'object' &&
      (msg.content as { subtype?: unknown }).subtype === 'background_continue'
    ) {
      // The server projects the <task-notification> prompt that opened this
      // turn; its XML never reaches the UI.
      const notifications = (msg.content as { notifications?: unknown }).notifications
      const tasks = (Array.isArray(notifications) ? notifications : []).flatMap((item) => {
        if (!item || typeof item !== 'object') return []
        const { taskId, summary } = item as { taskId?: unknown; summary?: unknown }
        return typeof taskId === 'string' && taskId
          ? [{ taskId, summary: typeof summary === 'string' ? summary : '' }]
          : []
      })
      uiMessages.push(buildBackgroundContinueMessage(tasks, timestamp, msg.id || undefined))
      continue
    }
    if (msg.type === 'system' && typeof msg.content === 'string') {
      if (msg.content.trim() === 'Conversation compacted' || msg.content.trim() === 'Context compacted') {
        const compactMessages = appendOrUpdateTailCompactSummary(
          uiMessages,
          { title: 'Context compacted', phase: 'complete' },
          timestamp,
        )
        uiMessages.splice(0, uiMessages.length, ...compactMessages)
        continue
      }

      const localCommand = parseGoalCommandFromLocalCommand(msg.content)
      if (localCommand) {
        pendingGoalCommand = localCommand
        if (localCommand.name === 'goal') {
          uiMessages.push({
            id: msg.id || nextId(),
            type: 'user_text',
            content: formatVisibleLocalCommand(localCommand),
            timestamp,
          })
        }
        continue
      }

      const localCommandOutput = extractLocalCommandOutputText(msg.content)
      if (localCommandOutput) {
        const goalEvent = parseGoalCommandOutput(localCommandOutput, pendingGoalCommand)
        pendingGoalCommand = null
        if (goalEvent) {
          uiMessages.push({
            id: msg.id || nextId(),
            type: 'goal_event',
            ...goalEvent,
            timestamp,
          })
        }
        continue
      }
    }
    if (msg.type === 'user' && typeof msg.content === 'string') {
      const localCommandOutput = extractLocalCommandOutputText(msg.content)
      if (localCommandOutput && isCompactLocalCommandOutput(localCommandOutput)) {
        continue
      }

      const compactSummary = extractCompactSummaryContent(msg.content)
      if (compactSummary) {
        const compactMessages = appendOrUpdateTailCompactSummary(
          uiMessages,
          {
            title: 'Context compacted',
            phase: 'complete',
            summary: compactSummary,
          },
          timestamp,
        )
        uiMessages.splice(0, uiMessages.length, ...compactMessages)
        continue
      }

      if (isTeammateMessage(msg.content)) {
        if (!includeTeammateMessages) continue
        const teammateMessages = extractVisibleTeammateMessages(msg.content)
        if (teammateMessages.length === 0) continue
        const sender = teammateMessages[0]!.from
        uiMessages.push({
          id: msg.id || nextId(),
          type: 'user_text',
          content: teammateMessages.map((message) => message.content).join('\n\n'),
          // Preserve envelope occurrences for member-send reconciliation. A
          // mailbox batch is one model prompt but can acknowledge many sends.
          modelContent: msg.content,
          ...(msg.id ? { transcriptMessageId: msg.id } : {}),
          ...(sender ? { teammateFrom: sender } : {}),
          timestamp,
        })
        continue
      }
      const parsed = extractRestoredUserDisplay(msg.content)
      const references = normalizeSessionReferences(msg.sessionReferences ?? parsed.sessionReferences)
      uiMessages.push({
        id: msg.id || nextId(),
        type: 'user_text',
        content: parsed.content,
        ...(references.length ? { sessionReferences: references } : {}),
        ...(msg.collaboration ? { collaboration: msg.collaboration } : {}),
        ...expertiseSnapshot(msg.expertise),
        ...(validScheduledTaskTrigger(msg.scheduledTask) ? { scheduledTask: msg.scheduledTask } : {}),
        ...(msg.id ? { transcriptMessageId: msg.id } : {}),
        ...(parsed.modelContent ? { modelContent: parsed.modelContent } : {}),
        ...(parsed.attachments ? { attachments: parsed.attachments } : {}),
        timestamp,
      })
      continue
    }
    if (msg.type === 'assistant' && typeof msg.content === 'string') {
      if (!msg.content.trim()) continue
      uiMessages.push({
        id: msg.id || nextId(),
        type: 'assistant_text',
        content: msg.content,
        ...(msg.id ? { transcriptMessageId: msg.id } : {}),
        timestamp,
        model: msg.model,
      })
      continue
    }
    if ((msg.type === 'assistant' || msg.type === 'tool_use') && Array.isArray(msg.content)) {
      for (const [blockIndex, block] of (msg.content as AssistantHistoryBlock[]).entries()) {
        if (block.type === 'thinking' && block.thinking) pushAssistantHistoryThinking(uiMessages, `${msg.id}-block-${blockIndex}`, block.thinking, timestamp)
        else if (block.type === 'text' && block.text) {
          pushAssistantHistoryText(
            uiMessages,
            block.text,
            timestamp,
            msg.model,
            msg.id || undefined,
            msg.id ? `${msg.id}-block-${blockIndex}` : undefined,
          )
        }
        else if (block.type === 'tool_use') uiMessages.push({ id: `${msg.id}-block-${blockIndex}`, type: 'tool_use', toolName: block.name ?? 'unknown', toolUseId: block.id ?? '', originalToolUseId: block.original_tool_use_id, input: block.input, timestamp, parentToolUseId: msg.parentToolUseId })
      }
      continue
    }
    if ((msg.type === 'user' || msg.type === 'tool_result') && Array.isArray(msg.content)) {
      const visibleTextParts: string[] = []
      const modelTextParts: string[] = []
      const attachments: UIAttachment[] = []
      const imageSourcePaths: string[] = []
      let teammateSender: string | undefined
      const blocks = msg.content as UserHistoryBlock[]
      const hasImageBlock = blocks.some((block) => block.type === 'image')
      // toolUseResult belongs to the entire message, not to each result in a batch.
      const results = blocks.filter(block => block.type === 'tool_result')
      const result = results.length === 1 ? results[0] : undefined
      const issuer = msg.sourceToolAssistantUUID
      const call = result?.tool_use_id && calls.get(toolStreamKey(result.tool_use_id, issuer))
      const toolName = call && call.index < messageIndex && call.parentToolUseId === msg.parentToolUseId &&
        call.block.original_tool_use_id === result?.original_tool_use_id &&
        // A nested call is shown as ordinary tool output when its parent is present.
        !(call.block.name === 'ScheduledTask' && msg.parentToolUseId && calls.has(toolStreamKey(msg.parentToolUseId)))
        ? call.block.name : undefined
      for (const [blockIndex, block] of blocks.entries()) {
        if (block.type === 'text' && block.text && isTeammateMessage(block.text)) {
          modelTextParts.push(block.text)
          if (!includeTeammateMessages) continue
          const teammateMessages = extractVisibleTeammateMessages(block.text)
          teammateSender ??= teammateMessages.find((message) => message.from)?.from
          visibleTextParts.push(...teammateMessages.map((message) => message.content))
        } else if (block.type === 'text' && block.text) {
          modelTextParts.push(block.text)
          const imageSourcePath = hasImageBlock ? extractImageMetadataSourcePath(block.text) : undefined
          if (imageSourcePath) {
            imageSourcePaths.push(imageSourcePath)
          }
          if (!hasImageBlock || !isGeneratedImageMetadataText(block.text)) {
            visibleTextParts.push(block.text)
          }
        }
        else if (block.type === 'image') attachments.push(normalizeHistoryImageAttachment(block))
        else if (block.type === 'file') attachments.push({ type: 'file', name: block.name || 'file' })
        else if (block.type === 'tool_result') uiMessages.push({
          id: `${msg.id}-block-${blockIndex}`,
          type: 'tool_result',
          toolUseId: block.tool_use_id ?? '',
          ...(issuer && { sourceToolAssistantUUID: issuer }),
          originalToolUseId: block.original_tool_use_id,
          content: normalizeHistoryToolResultContent(block, msg.toolUseResult, toolName),
          isError: !!block.is_error,
          timestamp,
          parentToolUseId: msg.parentToolUseId,
        })
      }
      applyImageMetadataSourcePaths(attachments, imageSourcePaths)
      if (visibleTextParts.length > 0 || attachments.length > 0) {
        const visibleText = visibleTextParts.join('\n')
        const modelText = modelTextParts.join('\n')
        const visualSelectionDisplay =
          msg.type === 'user' && hasImageBlock
            ? parseVisualSelectionHistoryPrompt(modelText)
            : null
        if (visualSelectionDisplay) {
          applyVisualSelectionHistoryDisplay(attachments, visualSelectionDisplay)
        }
        const parsed = extractRestoredUserDisplay(visibleText)
        const references = normalizeSessionReferences(msg.sessionReferences ?? parsed.sessionReferences)
        const userContent = visualSelectionDisplay
          ? visualSelectionDisplay.batch
            ? t('browser.selection.batchMessage', { count: visualSelectionDisplay.items.length })
            : ''
          : parsed.content
        const modelContent = visualSelectionDisplay || modelText !== visibleText ? modelText : parsed.modelContent
        const allAttachments = [...(parsed.attachments ?? []), ...attachments]
        uiMessages.push({
          id: msg.id || nextId(),
          type: 'user_text',
          content: userContent,
          ...expertiseSnapshot(msg.expertise),
          ...(validScheduledTaskTrigger(msg.scheduledTask) ? { scheduledTask: msg.scheduledTask } : {}),
          ...(references.length ? { sessionReferences: references } : {}),
          ...(msg.id ? { transcriptMessageId: msg.id } : {}),
          ...(modelContent ? { modelContent } : {}),
          ...(teammateSender ? { teammateFrom: teammateSender } : {}),
          attachments: allAttachments.length > 0 ? allAttachments : undefined,
          timestamp,
        })
      }
    }
    if (msg.type === 'system' && msg.content && typeof msg.content === 'object') {
      const subtype = (msg.content as { subtype?: unknown }).subtype
      if (subtype === 'memory_saved') {
        const id = nonEmptyHistoryIdentityPart(msg.id)
        if (id && memoryReceiptIds.has(id)) continue
        const files = normalizeMemoryEventFiles(msg.content)
        if (files.length > 0) {
          const receipt: UIMessage = {
            id: id ?? nextId(),
            type: 'memory_event',
            event: 'saved',
            files,
            message: typeof (msg.content as { message?: unknown }).message === 'string'
              ? (msg.content as { message: string }).message
              : undefined,
            teamCount: normalizeMemoryTeamCount(msg.content),
            timestamp,
          }
          if (id) {
            memoryReceiptIds.add(id)
            memoryReceiptSources.set(receipt, 'history')
          }
          uiMessages.push(receipt)
        }
      }
    }
  }
  return uiMessages
}

function extractLastTodoWriteFromHistory(messages: MessageEntry[]): Array<{ content: string; status: string; activeForm?: string }> | null {
  let foundIndex = -1
  let todos: Array<{ content: string; status: string; activeForm?: string }> | null = null
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    if (msg.parentToolUseId) continue
    if ((msg.type === 'assistant' || msg.type === 'tool_use') && Array.isArray(msg.content)) {
      const blocks = msg.content as AssistantHistoryBlock[]
      for (let j = blocks.length - 1; j >= 0; j--) {
        const block = blocks[j]!
        if (block.type === 'tool_use' && block.name === 'TodoWrite') {
          const input = block.input as { todos?: unknown } | undefined
          if (input && Array.isArray(input.todos)) {
            todos = input.todos as Array<{ content: string; status: string; activeForm?: string }>
            foundIndex = i
            break
          }
        }
      }
      if (todos) break
    }
  }
  if (!todos) return null
  const allDone = todos.every((t) => t.status === 'completed')
  if (allDone) {
    for (let i = foundIndex + 1; i < messages.length; i++) {
      if (messages[i]!.type === 'user' && !messages[i]!.parentToolUseId && messages[i]!.content) return null
    }
  }
  return todos
}

const TASK_RELATED_TOOL_NAMES = new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList'])

function hasUserMessagesAfterTaskCompletion(messages: MessageEntry[]): boolean {
  let lastTaskIndex = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    if (msg.parentToolUseId) continue
    if ((msg.type === 'assistant' || msg.type === 'tool_use') && Array.isArray(msg.content)) {
      const blocks = msg.content as AssistantHistoryBlock[]
      if (blocks.some((b) => b.type === 'tool_use' && TASK_RELATED_TOOL_NAMES.has(b.name ?? ''))) { lastTaskIndex = i; break }
    }
  }
  if (lastTaskIndex < 0) return false
  for (let i = lastTaskIndex + 1; i < messages.length; i++) {
    if (messages[i]!.type === 'user' && !messages[i]!.parentToolUseId) return true
  }
  return false
}
