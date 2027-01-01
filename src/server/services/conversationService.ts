import { imageUpload, isInlineImageAttachment, uploadName } from '../../shared/attachmentReferences.js'
import { parseAgentCommandArgs } from '../../commands/agent.js'
import { parseSlashCommand } from '../../utils/slashCommandParsing.js'
import { matchPromptCommand, type PromptCommandMaterials, type PromptCommandSelection } from '../../shared/promptCommand.js'
import { validateWorkflowName } from '../../utils/workflows/meta.js'
import { parseExpertiseSelection, type ExpertiseSelection } from '../../shared/expertise.js'
import { readRuntimeModes, supportsClaudeFast, type RuntimeModes } from '../../shared/runtimeModes.js'
import { sanitizeRetryDiagnosticText } from '../../services/api/errorUtils.js'
import {
  captureSideChatStartup, closeSideChatsForParent, getSideChat, isSideChatId,
  releaseSideChatInput, SIDE_CHAT_BOUNDARY,
} from './sideChatRegistry.js'
import type { TeamPlanRecord } from '../../shared/teamPlan.js'
import { migrationMaintenance, waitForMigrationExit } from '../migrationMaintenance.js'
import type { BrowserSessions } from './browserSessions.js'
import { powerActivityClock } from './powerActivityClock.js'
import { PROMPT_OPTIMIZE_TIMEOUT_MS } from '../../utils/promptOptimize.js'
import { SDKPromptSuggestionActivityMessageSchema } from '../../entrypoints/sdk/coreSchemas.js'
/**
 * ConversationService — CLI subprocess manager
 *
 * Each desktop session owns one CLI subprocess. The subprocess talks back to
 * the desktop server over the SDK WebSocket bridge, while the desktop UI talks
 * to the server over its own client WebSocket.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { RuntimeAttachment, RuntimeReference } from '../runtime/contract.js'
import { ApiError } from '../middleware/errorHandler.js'
import { beginProviderTrace, ProviderService, type ProviderProcessBinding } from './providerService.js'
import { hahaOAuthService } from './hahaOAuthService.js'
import { SettingsService } from './settingsService.js'
import type { SessionRuntimeSelection } from '../../shared/sessionDelegation.js'
import {
  OPENAI_CODEX_OAUTH_FILE_ENV_KEY,
  OPENAI_OAUTH_PROVIDER_ENV_KEY,
  isOpenAIOfficialProviderId,
} from './openaiOfficialProvider.js'
import {
  GROK_MODEL_CATALOG_ENV_KEY,
  GROK_OAUTH_FILE_ENV_KEY,
  GROK_OAUTH_PROVIDER_ENV_KEY,
} from './grokOfficialProvider.js'
import {
  DEEPSEEK_OAUTH_FILE_ENV_KEY,
  DEEPSEEK_OAUTH_PROVIDER_ENV_KEY,
} from './deepseekAccountProvider.js'
import {
  OPENAI_CODEX_REASONING_EFFORT_ENV_KEY,
  isOpenAIReasoningEffort,
} from '../../services/openaiAuth/models.js'
import {
  IMAGE_GENERATION_API_KEY_ENV_KEY,
  IMAGE_GENERATION_BASE_URL_ENV_KEY,
  IMAGE_GENERATION_MODEL_ENV_KEY,
  IMAGE_GENERATION_PROVIDER_ID_ENV_KEY,
  IMAGE_GENERATION_PROVIDER_KIND_ENV_KEY,
} from '../../services/imageGeneration/config.js'
import { sessionService, type MessageEntry } from './sessionService.js'
import { splitSessionReferenceContext } from './sessionReferenceContext.js'
import { diagnosticsService } from './diagnosticsService.js'
import {
  isMaterializedWorktreeLaunch,
  prepareSessionWorkspace,
  shouldCreateWorktreeForSessionLaunch,
  type PreparedSessionWorkspace,
} from './repositoryLaunchService.js'
import {
  buildClaudeCliArgs,
  isMobileSidecar,
  resolveClaudeCliLauncher,
} from '../../utils/desktopBundledCli.js'
import {
  resolveClaudeCodeRuntimeId,
  resolveClaudeCodeRuntimePath,
  type ClaudeCodeRuntimeId,
} from './claudeCodeRuntimeService.js'
import {
  ASK_USER_QUESTION_CLARIFY_MESSAGE,
  ASK_USER_QUESTION_CLARIFY_WITH_QUESTIONS_PREFIX,
  isPlanExecutionContent,
  PLAN_REJECTION_MESSAGE,
  PLAN_REJECTION_WITH_REASON_PREFIX,
  REJECT_MESSAGE,
  REJECT_MESSAGE_WITH_REASON_PREFIX,
} from '../../constants/messages.js'
import { getEchoFlowConfigDir, getEchoFlowInternalDir } from './echoFlowConfigRoot.js'
import { resolveRelocatedAttachmentPath } from '../../utils/storageRelocations.js'
import { findCanonicalGitRoot } from '../../utils/git.js'
import { sanitizePath } from '../../utils/path.js'
import { isProviderManagedEnvVar, PROVIDER_CLIENT_IDENTITY_ENV_KEY } from '../../utils/managedEnvConstants.js'
import { getProcessEnvWithTerminalShellEnvironment } from '../../utils/terminalShellEnvironment.js'
import { attributionHeaderEnvForModel } from './attributionHeaderPolicy.js'
import {
  buildNetworkEnvironment,
  loadNetworkSettings,
  resolveStreamMaxDurationMs,
  resolveStreamToolInputDurationMs,
  SYSTEM_PROXY_URL_ENV,
  type NetworkSettings,
  resolveProviderNetworkSettings,} from './networkSettings.js'
import { readTraceCaptureSettings, traceCaptureService } from './traceCaptureService.js'
import {
  killWindowsProcessTree,
  type WindowsTaskkillSpawn,
} from '../../utils/windowsProcessTree.js'
import { logError } from '../../utils/log.js'
import { normalizeAutoQuestionSettings } from '../../shared/autoQuestionSettings.js'
import { decideAutoQuestionAnswers, type AutoQuestion } from './autoQuestionDecisionService.js'
import {
  createImageMetadataText,
  maybeResizeAndDownsampleImageBuffer,
} from '../../utils/imageResizer.js'
import { deleteEnvWithLegacy, envNamesWithLegacy, readEnvWithLegacy, setEnvWithLegacyCleanup } from '../../shared/brandCompatibility.js'
import { PRODUCT_IDENTITY, PRODUCT_NAME } from '../../utils/productIdentity.generated.js'


const MAX_CAPTURED_PROCESS_LINES = 80
const MAX_CAPTURED_SDK_MESSAGES = 40
const MAX_CAPTURED_SDK_SUMMARY = 20
export const MAX_CAPTURED_SDK_MESSAGE_BYTES = 64 * 1024
export const MAX_CAPTURED_SDK_TOTAL_BYTES = 512 * 1024
const MAX_CAPTURED_SDK_DIAGNOSTIC_TEXT_BYTES = 4 * 1024
const CONTROL_READY_POLL_MS = 50
/**
 * 记住多少条已处理的 SDK 消息 uuid，用来挡掉 CLI 重连时的重放。
 * CLI 侧重放缓冲是 DEFAULT_MAX_BUFFER_SIZE = 1000 条
 * （src/cli/transports/WebSocketTransport.ts），这里留一倍余量，
 * 保证整个缓冲区被重放时每一条都还认得出来。
 */
const MAX_SEEN_SDK_MESSAGE_UUIDS = 2_000
const AUTO_MEMORY_DIRNAME = 'memory'
export const DESKTOP_CLI_GRACEFUL_SHUTDOWN_TIMEOUT_MS = 6_000

/**
 * Severity for a CLI subprocess exit, by exit code.
 *
 * For exits outside the explicit stop path, distinguish crash from teardown:
 *  - 0            clean exit
 *  - null         terminated by a signal with no numeric code
 *  - 143 (SIGTERM), 137 (SIGKILL): killed — shutdown / user stop / OS reclaim
 * None of these are a crash the user needs flagged in red. Any other non-zero
 * code is a genuine "it died mid-chat" failure and stays an error.
 */
export function cliExitSeverity(code: number | null): 'info' | 'error' {
  if (code === 0 || code === null || code === 143 || code === 137) return 'info'
  return 'error'
}

/**
 * Builds the denial text the CLI hands to the model as tool_result content.
 *
 * The model reads this verbatim, so it has to carry the instruction the desktop
 * UI can't: a plain tool denial means "stop and wait for me", a rejected plan
 * means "keep planning", and a question the user wants to talk over means "ask
 * them what needs clarifying". Both plan renderers (the CLI's
 * renderToolUseRejectedMessage, the desktop's extractPlanPreview) read the plan
 * from the tool input, so nothing here needs to echo the plan back.
 */
export function buildDenyMessage(
  toolName: string | undefined,
  denyMessage: string | undefined,
): string {
  const feedback = denyMessage?.trim()
  if (toolName === 'ExitPlanMode') {
    return feedback
      ? `${PLAN_REJECTION_WITH_REASON_PREFIX}${feedback}`
      : PLAN_REJECTION_MESSAGE
  }
  // "Chat about this" is a denial only in transport terms — the user wants to
  // keep talking, not to stop the turn. REJECT_MESSAGE's "STOP and wait" would
  // contradict that and leave them staring at a silent turn.
  if (toolName === 'AskUserQuestion') {
    return feedback
      ? `${ASK_USER_QUESTION_CLARIFY_WITH_QUESTIONS_PREFIX}${feedback}`
      : ASK_USER_QUESTION_CLARIFY_MESSAGE
  }
  return feedback
    ? `${REJECT_MESSAGE_WITH_REASON_PREFIX}${feedback}`
    : REJECT_MESSAGE
}

export function buildConversationCliSpawnOptions(
  cwd: string,
  env: NodeJS.ProcessEnv,
) {
  return {
    cwd,
    env,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    windowsHide: true,
  } as const
}

type AttachmentRef = {
  type: 'file' | 'image'
  name?: string
  path?: string
  data?: string
  mimeType?: string
  isDirectory?: boolean
}

type UserContentBlock = Record<string, unknown>

export type ScheduledTaskProcess = {
  isCurrent(): boolean
  /** Aborted only after this particular CLI exits and both output streams drain. */
  drained: AbortSignal
}

type SendMessageOptions = {
  /** The original single composer pick. The CLI still resolves the command for this turn. */
  selectedCommand?: PromptCommandSelection
  browserSessions?: BrowserSessions
  ultracode?: boolean
  /** Explicit false distinguishes a human copy of the plan prompt from a legacy sender. */
  planExecution?: boolean
  expertise?: ExpertiseSelection
  canSend?: () => boolean
  /** Revalidate the captured account after attachment and credential preparation. */
  beforeSend?: () => Promise<boolean>
  /** The caller retains durable mail until the SDK accepts the frame. */
  requireConnected?: boolean
  messageUuid?: string
  onCommitted?: () => void
  /**
   * Server-generated input the user did not type (team runtime notices). The
   * CLI then does not treat the turn as user-started, so it skips per-turn
   * extras such as next-prompt suggestions.
   */
  synthetic?: boolean
}

async function attachedPromptCommand(
  content: string,
  selection: PromptCommandSelection,
): Promise<PromptCommandSelection | undefined> {
  const { content: body } = splitSessionReferenceContext(content)
  const picked = matchPromptCommand(body, selection)
  if (!picked) return
  const { kind, name, contextLength = 0 } = picked
  const parsed = parseSlashCommand(body.slice(contextLength))
  if (!parsed || parsed.isMcp) return
  if (kind === 'agent') {
    if (parsed.commandName === 'agent' && parseAgentCommandArgs(parsed.args)?.agentType === name) return picked
    return
  }
  if (kind !== 'workflow' || name !== parsed.commandName) return
  // Discovery qualifies registered plugin workflows as plugin:name.
  const parts = name.split(':')
  if (parts.length > 2 || parts.some(validateWorkflowName)) return
  // QueryEngine acknowledges local commands before input processing. Keep
  // reserved names and aliases out of the command position even on a stale pick.
  if (name === 'login' || name === 'logout') return
  try {
    const { builtInCommandNames } = await import('../../commands.js')
    if (!builtInCommandNames().has(name)) return picked
  } catch (error) {
    // The built-in registry can be unavailable before CLI auth/config setup.
    logError(error)
  }
}

type HandleSdkPayloadOptions = {
  canAcceptPermissionRequest?: (message: any) => boolean
}

type MaterializedAttachments = {
  paths: string[]
  commandAttachments: NonNullable<PromptCommandMaterials['attachments']>
  imageBlocks: Array<{ type: 'image'; source: { type: 'base64'; media_type: string; data: string } }>
  imageMetadataTexts: string[]
}

type SessionOutputCallback = (msg: any) => void

// SDK correlation IDs are strings. This namespace keeps even late errors and
// cancel acknowledgements out of the replay buffer and conversation listeners.
const PROMPT_CONTROL_PREFIX = 'prompt-optimize:'

type TrackedPermissionRequest = {
  requestInstanceId?: string
  toolName: string
  agentId?: string
  ambiguousOnLead?: boolean
  toolUseId?: string
  description?: string
  displayName?: string
  input: Record<string, unknown>
  permissionSuggestions?: unknown[]
  autoAnswerTimer?: ReturnType<typeof setTimeout>
  autoAnswerAbortController?: AbortController
  autoAnswerCancelled?: boolean
  autoAnswerCreatedAt?: number
  autoAnswerDeadline?: number | null
  autoAnswerGeneration?: number
}

function stripAutomaticQuestionMarker(input: Record<string, unknown>): Record<string, unknown> {
  const metadata = input.metadata
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return input
  const { autoAnswered: _untrusted, ...rest } = metadata as Record<string, unknown>
  return { ...input, metadata: rest }
}

function parseAutoQuestions(input: Record<string, unknown>): AutoQuestion[] | null {
  if (!Array.isArray(input.questions) || input.questions.length < 1 || input.questions.length > 4) return null
  const questions: AutoQuestion[] = []
  const seenQuestions = new Set<string>()
  for (const value of input.questions) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const question = value as Record<string, unknown>
    if (typeof question.question !== 'string' || !question.question.trim() ||
      seenQuestions.has(question.question) || !Array.isArray(question.options) ||
      question.options.length < 2 || question.options.length > 4) return null
    seenQuestions.add(question.question)
    const options: AutoQuestion['options'] = []
    const seenLabels = new Set<string>()
    for (const item of question.options) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null
      const option = item as Record<string, unknown>
      if (typeof option.label !== 'string' || !option.label.trim() || seenLabels.has(option.label)) return null
      seenLabels.add(option.label)
      options.push({ label: option.label, ...(typeof option.description === 'string' ? { description: option.description } : {}) })
    }
    questions.push({
      question: question.question,
      options,
      multiSelect: question.multiSelect === true,
    })
  }
  return questions
}

function autoQuestionConversationText(messages: MessageEntry[], includeSidechain = false): string {
  const parts = messages.flatMap((message) => {
    if ((message.type !== 'user' && message.type !== 'assistant') ||
      (!includeSidechain && (message.isSidechain || message.parentToolUseId))) return []
    if (typeof message.content === 'string') return [`${message.type}: ${message.content}`]
    if (!Array.isArray(message.content)) return []
    const text = message.content.flatMap((block) =>
      block && typeof block === 'object' &&
      'type' in block && block.type === 'text' &&
      'text' in block && typeof block.text === 'string' ? [block.text] : [],
    ).join('\n')
    return text ? [`${message.type}: ${text}`] : []
  })
  return parts.join('\n').slice(-4_000)
}

function networkRoutingFingerprint(
  settings: NetworkSettings,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return JSON.stringify({
    timeoutMs: settings.aiRequestTimeoutMs,
    proxyMode: settings.proxy.mode,
    manualProxyUrl: settings.proxy.mode === 'manual' ? settings.proxy.url.trim() : '',
    systemProxyUrl:
      settings.proxy.mode === 'system'
        ? env[SYSTEM_PROXY_URL_ENV]?.trim() || ''
        : '',
    noProxy: env.no_proxy || env.NO_PROXY || '',
  })
}

type ResolvedCliRuntime = { cliRuntimeId?: ClaudeCodeRuntimeId; command: string[] }

// Bun reports a dropped frame as 0 and buffered backpressure as -1.
type SdkSocket = { send(data: string): number | void }

type DesktopOAuthBinding = {
  readonly grantId: string
  readonly accountUuid?: string
  accessToken: string
  recovery?: Promise<boolean>
}

type ProcessExit = {
  pid: number | null
  drained: Promise<void>
  blocksStartup: boolean
}

type SessionStopOptions = {
  keepTeamWorkers?: boolean
  requireExit?: boolean
  reason?: 'rewind'
  signal?: AbortSignal
  worker?: Pick<TeamWorkerStart, 'parentSessionId' | 'memberId' | 'planId'>
}

type SessionProcess = {
  releaseSideChatInput?: () => Promise<void>
  browser?: { sessions: BrowserSessions; lifetime: AbortController }
  lean?: boolean
  providerBinding?: ProviderProcessBinding
  updateRecordingPermission?: ProviderProcessBinding['updateRecordingPermission']
  providerTurnPending?: boolean
  providerRunActive?: boolean
  cliRuntime: ResolvedCliRuntime
  runtimeSelection?: SessionRuntimeSelection
  proc: Bun.PipedSubprocess
  outputCallbacks: SessionOutputCallback[]
  workDir: string
  permissionMode: string
  teamWorker?: TeamWorkerStart
  providerId?: string | null
  providerConfigFingerprint?: string
  providerAuth?: { baseUrl: string; apiKey: string; authToken: string }
  networkRoutingFingerprint: string
  networkDerivedFirstTokenTimeout: boolean
  networkDerivedStreamMaxDuration: boolean
  networkDerivedToolInputDuration: boolean
  sdkToken: string
  sdkSocket: SdkSocket | null
  sdkAttached: Promise<void>
  resolveSdkAttached: (() => void) | null
  pendingOutbound: Array<string | { line: string; grantId: string }>
  startupPending: boolean
  startupExitCode: number | null
  stdoutLines: string[]
  stderrLines: string[]
  outputDrain: Promise<void>
  stopping?: ProcessExit
  /** One deliberate stop attempt. The exit barrier outlives a timed-out attempt. */
  requestedStop?: Promise<void>
  scheduledTaskLifetime?: AbortController
  /**
   * UUID 的 SDK 消息一旦处理过就记在这里，用于挡掉 CLI 重连时的整轮重放。
   * 详见 handleSdkPayload 里的说明。插入顺序即淘汰顺序（Set 保序）。
   */
  seenSdkMessageUuids: Set<string>
  sdkMessages: any[]
  sdkMessageBytes?: number
  initMessage: any | null
  usesOfficialOAuth: boolean
  // The official route also supports settings-only sessions without an injected login.
  officialOAuth?: DesktopOAuthBinding
  pendingPermissionRequests: Map<string, TrackedPermissionRequest>
  // A claimed ID with a pending request has unknown delivery. Once the request
  // closes, remember the ID until its owner retires to suppress late replays.
  permissionResponseRequestIds?: Set<string>
  // A late lead decision can outlive the worker that first used this ID.
  relayedPermissionIds?: Set<string>
  autoResolvedRequestIds?: Set<string>
  pendingControlRequests: Map<string, (reason: Error) => void>
  promptControl?: { id: string; receive: SessionOutputCallback; interrupt: (reason: Error) => void }
  /** Last value sent with `set_prompt_suggestions`; the CLI starts disabled. */
  promptSuggestionsEnabled?: boolean
  promptSuggestionGenerations?: Set<string>
  promptSuggestionExited?: boolean
}

export type PendingPermissionRequest = {
  requestId: string
  requestInstanceId?: string
  agentId?: string
  toolName: string
  toolUseId?: string
  input: Record<string, unknown>
  description?: string
  displayName?: string
  autoAnswerDeadline?: number | null
}

export type TeamWorkerStart = {
  planId?: string
  canSpawn?: () => boolean
  parentSessionId: string
  teamName: string
  memberId: string
  name: string
  systemPrompt: string
  tools?: string[]
  agentDefinition?: Record<string, unknown>
  /**
   * Restart a worker whose process stopped by resuming its own transcript.
   * A worker never inherits the parent's launch metadata, so resume is opt-in.
   */
  resume?: boolean
}

/**
 * Hooks for the server-owned Agent Teams runtime. Workers are independent
 * processes, so the lead's process lifecycle must not decide their fate on its
 * own: a lead restart keeps them, and Stop lets the runtime pause them first.
 */
export type TeamInterrupt = {
  plan?: TeamPlanRecord
  cancelStartup: (plan: TeamPlanRecord) => void
  stopWorker: (sessionId: string, memberId: string, planId?: string) => Promise<void>
  trackPause: (write: Promise<void>) => void
}

export type TeamRuntimeListener = {
  /** Synchronously before Stop kills a lead's workers; true when it paused a running team. */
  leadInterrupted?: (parentSessionId: string, interrupt?: TeamInterrupt) => boolean | void
  /** After any CLI session finished starting. */
  sessionStarted?: (sessionId: string, info: { isTeamWorker: boolean }) => void
}

export type SessionStartOptions = RuntimeModes & {
  teamWorker?: TeamWorkerStart
  startupSignal?: AbortSignal
  permissionMode?: string
  model?: string
  effort?: string
  thinking?: 'enabled' | 'adaptive' | 'disabled'
  providerId?: string | null
  /** Session metadata only. The CLI receives the resolved provider and model. */
  runtimePreserveProvider?: boolean
  runtimeAccountRevision?: string
  cliRuntimeId?: ClaudeCodeRuntimeId
  persistCliRuntimeId?: boolean
  resumeInterruptedTurn?: boolean
  prewarm?: boolean
}

export class ProcessExitUnconfirmedError extends Error {
  constructor(readonly sessionId: string) {
    super(`CLI process did not confirm exit for session: ${sessionId}`)
    this.name = 'ProcessExitUnconfirmedError'
  }
}

export class ConversationStartupError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'WORKDIR_INVALID'
      | 'CLI_AUTH_REQUIRED'
      | 'CLI_SESSION_CONFLICT'
      | 'LEAN_CAPABILITY_UNAVAILABLE'
      | 'SESSION_ENGINE_UNAVAILABLE'
      | 'CLI_START_FAILED'
      | 'CLI_SPAWN_FAILED'
      | 'SESSION_DELETED',
    readonly retryable = false,
  ) {
    super(message)
    this.name = 'ConversationStartupError'
  }
}

/** Proof that the SDK did not accept this control frame. */
export class ControlRequestNotSentError extends Error {}

/** The control frame was written, but its outcome could not be confirmed. */
export class ControlRequestOutcomeUnknownError extends Error {
  readonly outcome = 'unknown' as const

  constructor(readonly requestSubtype: string, cause?: Error) {
    super(cause?.message ?? 'Control request outcome is unknown for ' + requestSubtype, { cause })
    this.name = 'ControlRequestOutcomeUnknownError'
  }
}

/**
 * How a CLI's process tree is stopped. Production uses the real platform,
 * environment and Bun.spawn; tests inject them.
 */
export type ConversationServiceProcessDeps = {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  spawnTaskkill?: WindowsTaskkillSpawn
}

export class ConversationService {
  private sessions = new Map<string, SessionProcess>()
  private readonly starting = new Map<string, number>()
  private readonly rewinding = new Set<string>()
  private readonly pendingExits = new Map<string, Set<ProcessExit>>()
  // Keep the exit barrier through prewarms and failed starts until fresh user input.
  private revokedProviderSessions = new Map<string, ProcessExit>()
  private teamStopOperations = new Map<string, Promise<void>>()
  private teamRuntimeListeners = new Set<TeamRuntimeListener>()
  private deletedSessions = new Set<string>()
  private providerService = new ProviderService()
  private pendingPermissionModeChanges = new Map<string, Map<string, number>>()
  private promptSuggestionClientSessions = new Set<string>()
  private promptSuggestionsSettingEnabled = false
  // Retired runtimes keep ownership until their actual process exits.
  private promptSuggestionWorkOwners = new Set<SessionProcess>()
  private readonly processDeps: ConversationServiceProcessDeps

  constructor(processDeps: ConversationServiceProcessDeps = {}) {
    this.processDeps = processDeps
  }

  private clearAutoAnswerWait(request: TrackedPermissionRequest | undefined): void {
    if (request?.autoAnswerTimer) clearTimeout(request.autoAnswerTimer)
    request?.autoAnswerAbortController?.abort()
  }

  private clearSessionAutoAnswerWaits(session: SessionProcess): void {
    for (const request of session.pendingPermissionRequests.values()) {
      this.clearAutoAnswerWait(request)
    }
  }

  private retirePermissionRequest(session: SessionProcess, requestId: string): TrackedPermissionRequest | undefined {
    const pending = session.pendingPermissionRequests.get(requestId)
    if (!pending) return
    session.pendingPermissionRequests.delete(requestId)
    session.permissionResponseRequestIds ??= new Set()
    session.permissionResponseRequestIds.add(requestId)
    this.clearAutoAnswerWait(pending)
    powerActivityClock.changed()
    return pending
  }

  cancelAutoQuestionAnswer(sessionId: string, requestId: string, requestInstanceId?: string): void {
    const owner = this.pendingPermissionOwner(sessionId, requestId, requestInstanceId)
    if (!owner) return
    const request = owner.session.pendingPermissionRequests.get(requestId)
    if (request?.toolName !== 'AskUserQuestion' || request.autoAnswerCancelled) return
    console.info(`[ConversationService] Automatic answer cancelled by user activity: session=${owner.sessionId} request=${requestId}`)
    this.cancelQuestionCountdown(request)
    this.publishAutoQuestionDeadline(owner.sessionId, owner.session, requestId, request)
  }

  private cancelQuestionCountdown(request: TrackedPermissionRequest): void {
    request.autoAnswerCancelled = true
    request.autoAnswerGeneration = (request.autoAnswerGeneration ?? 0) + 1
    request.autoAnswerDeadline = null
    this.clearAutoAnswerWait(request)
    request.autoAnswerTimer = undefined
    request.autoAnswerAbortController = undefined
  }

  private publishAutoQuestionDeadline(sessionId: string, session: SessionProcess, requestId: string, request: TrackedPermissionRequest): boolean {
    const generation = request.autoAnswerGeneration
    const isCurrent = () => this.sessions.get(sessionId) === session &&
      session.pendingPermissionRequests.get(requestId) === request && request.autoAnswerGeneration === generation
    if (!isCurrent()) return false
    const message = {
      type: 'control_request', request_id: requestId,
      request: {
        subtype: 'can_use_tool', tool_name: request.toolName, tool_use_id: request.toolUseId,
        request_instance_id: request.requestInstanceId,
        input: request.input, description: request.description, display_name: request.displayName,
        ...(request.agentId && { agent_id: request.agentId }),
        auto_answer_deadline: request.autoAnswerDeadline ?? null,
      },
    }
    // Either listener can synchronously cancel or replace this countdown.
    this.notifyOutputCallbacks(sessionId, session.outputCallbacks, message)
    if (!isCurrent()) return false
    this.notifyWorkerLead(session, message)
    return isCurrent()
  }

  private notifyWorkerLead(session: SessionProcess, message: unknown): void {
    if (!session.teamWorker) return
    const { parentSessionId } = session.teamWorker
    const parent = this.sessions.get(parentSessionId)
    if (parent) this.notifyOutputCallbacks(parentSessionId, parent.outputCallbacks, message)
  }

  /** Apply setting changes to questions that are already waiting. */
  refreshAutoQuestionSettings(): void {
    for (const [sessionId, session] of this.sessions) {
      for (const [requestId, request] of session.pendingPermissionRequests) {
        if (request.toolName !== 'AskUserQuestion' || request.autoAnswerCancelled || session.permissionResponseRequestIds?.has(requestId)) continue
        this.clearAutoAnswerWait(request)
        request.autoAnswerGeneration = (request.autoAnswerGeneration ?? 0) + 1
        request.autoAnswerTimer = undefined
        request.autoAnswerAbortController = undefined
        void this.scheduleAutoQuestionAnswer(sessionId, session, requestId, request)
      }
    }
  }

  private async scheduleAutoQuestionAnswer(
    sessionId: string,
    session: SessionProcess,
    requestId: string,
    request: TrackedPermissionRequest,
  ): Promise<void> {
    if (request.toolName !== 'AskUserQuestion' || request.autoAnswerCancelled || session.permissionResponseRequestIds?.has(requestId)) return
    const generation = request.autoAnswerGeneration ?? 0
    try {
      const settings = normalizeAutoQuestionSettings(
        (await new SettingsService().getUserSettings()).autoQuestion,
      )
      if (request.autoAnswerCancelled || session.permissionResponseRequestIds?.has(requestId) ||
        (request.autoAnswerGeneration ?? 0) !== generation || this.sessions.get(sessionId) !== session ||
        session.pendingPermissionRequests.get(requestId) !== request) return
      request.autoAnswerCreatedAt ??= Date.now()
      request.autoAnswerDeadline = settings.enabled
        ? request.autoAnswerCreatedAt + settings.timeoutMinutes * 60_000
        : null
      if (!this.publishAutoQuestionDeadline(sessionId, session, requestId, request) || request.autoAnswerDeadline === null) return
      const remainingMs = Math.max(0, request.autoAnswerDeadline - Date.now())
      console.info(`[ConversationService] Automatic answer scheduled: session=${sessionId} request=${requestId} remainingMs=${remainingMs}`)
      request.autoAnswerTimer = setTimeout(() => {
        request.autoAnswerTimer = undefined
        void this.autoAnswerQuestion(sessionId, session, requestId, request)
      }, remainingMs)
    } catch (error) {
      console.warn(`[ConversationService] Cannot schedule automatic answer for ${sessionId}:`, error)
    }
  }

  private async autoAnswerQuestion(
    sessionId: string,
    session: SessionProcess,
    requestId: string,
    request: TrackedPermissionRequest,
  ): Promise<void> {
    if (request.autoAnswerCancelled || session.permissionResponseRequestIds?.has(requestId) || this.sessions.get(sessionId) !== session ||
      session.pendingPermissionRequests.get(requestId) !== request) return
    const skip = (reason: string) => {
      console.info(`[ConversationService] Automatic answer left pending: session=${sessionId} request=${requestId} reason=${reason}`)
    }
    const controller = new AbortController()
    request.autoAnswerAbortController = controller
    try {
      const settings = normalizeAutoQuestionSettings(
        (await new SettingsService().getUserSettings()).autoQuestion,
      )
      if (!settings.enabled) return skip('disabled')
      const questions = parseAutoQuestions(request.input)
      if (!questions) return skip('invalid_questions')
      const { messages } = await sessionService.getSessionHistoryPage(sessionId, {
        limit: 60,
        projectContext: false,
      }).catch(() => ({ messages: [] }))
      const rootContext = autoQuestionConversationText(messages)
      const agentContext = request.agentId
        ? autoQuestionConversationText(
            (await sessionService.getSubagentTranscript(sessionId, request.agentId, { bounded: true })
              .catch(() => ({ messages: [] }))).messages.slice(-60),
            true,
          )
        : ''
      const conversationText = request.agentId
        ? `${rootContext.slice(-2_000)}\n${agentContext.slice(-2_000)}`
        : rootContext
      if (!(request.agentId ? agentContext.trim() : rootContext.trim())) return skip('missing_context')
      const launchInfo = await sessionService.getSessionLaunchInfo(sessionId).catch(() => null)
      const providerId = session.providerId !== undefined
        ? session.providerId
        : launchInfo?.runtimeProviderId ?? null
      if (providerId === null && session.usesOfficialOAuth === false) return skip('missing_provider')
      // The CLI keeps its launch-time provider configuration. Never send its
      // conversation to a provider address or account edited while it waited.
      if (providerId && session.providerConfigFingerprint) {
        const current = await this.providerService.getProvider(providerId)
        if (JSON.stringify(current) !== session.providerConfigFingerprint) return skip('provider_changed')
      }
      console.info(`[ConversationService] Automatic answer decision started: session=${sessionId} request=${requestId}`)
      const answers = await decideAutoQuestionAnswers({
        questions,
        conversationText,
        providerId,
        sessionId,
        signal: controller.signal,
      })
      if (!answers) return skip('no_valid_model_answer')
      if (request.autoAnswerCancelled || controller.signal.aborted || this.sessions.get(sessionId) !== session ||
        session.pendingPermissionRequests.get(requestId) !== request) return
      if (!normalizeAutoQuestionSettings(
        (await new SettingsService().getUserSettings()).autoQuestion,
      ).enabled || controller.signal.aborted || this.sessions.get(sessionId) !== session ||
        session.pendingPermissionRequests.get(requestId) !== request) return

      const metadata = request.input.metadata
      const resolved = this.sendOwnedPermissionResponse({ sessionId, session }, requestId, true, undefined, {
        ...request.input,
        answers,
        metadata: {
          ...(metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {}),
          autoAnswered: true,
        },
      }, undefined, undefined, true)
      if (!resolved || this.sessions.get(sessionId) !== session || session.pendingPermissionRequests.has(requestId)) return
      session.autoResolvedRequestIds ??= new Set()
      session.autoResolvedRequestIds.add(requestId)
      const receipt = {
        type: 'control_response',
        ...(request.requestInstanceId && { request_instance_id: request.requestInstanceId }),
        response: { request_id: requestId, response: { behavior: 'allow' } },
      }
      this.notifyOutputCallbacks(sessionId, session.outputCallbacks, receipt)
      this.notifyWorkerLead(session, receipt)
    } catch (error) {
      console.warn(`[ConversationService] Automatic answer failed for ${sessionId}:`, error)
    } finally {
      if (request.autoAnswerAbortController === controller) {
        request.autoAnswerAbortController = undefined
      }
    }
  }

  private trackPendingPermissionModeChange(sessionId: string, mode: string, delta: 1 | -1): void {
    const sessionChanges = this.pendingPermissionModeChanges.get(sessionId) ?? new Map<string, number>()
    const nextCount = (sessionChanges.get(mode) ?? 0) + delta
    if (nextCount > 0) {
      sessionChanges.set(mode, nextCount)
      this.pendingPermissionModeChanges.set(sessionId, sessionChanges)
      return
    }
    sessionChanges.delete(mode)
    if (sessionChanges.size === 0) {
      this.pendingPermissionModeChanges.delete(sessionId)
    }
  }

  isPermissionModeChangePending(sessionId: string, mode: string): boolean {
    return (this.pendingPermissionModeChanges.get(sessionId)?.get(mode) ?? 0) > 0
  }

  private buildSessionCliArgs(
    sessionId: string,
    sdkUrl: string,
    shouldResume: boolean,
    options?: SessionStartOptions,
    repository?: PreparedSessionWorkspace['repository'],
    agentProfile: 'standard' | 'lean' = 'standard',
    additionalDirectories: readonly string[] = [],
    cliCommand?: readonly string[],
  ): string[] {
    const side = getSideChat(sessionId)
    const dangerousMode = process.env.CLAUDE_DANGEROUS_MODE === '1'
    const worktreeArgs =
      !shouldResume && repository?.worktree
        ? [
            '--worktree',
            repository.worktreeSlug || repository.worktreeBranch || repository.branch,
            '--worktree-base-ref',
            repository.baseRef,
          ]
        : []

    const args = [
      '--print',
      '--agent-profile', agentProfile,
      '--verbose',
      '--sdk-url',
      sdkUrl,
      '--enable-auth-status',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      // Desktop chat depends on partial assistant deltas; without this the
      // server only sees the completed assistant message at turn end.
      '--include-partial-messages',
      ...(side ? ['--resume', side.resumePath, '--resume-session-at', side.resumeAt, '--fork-session', '--session-id', side.cliSessionId, '--no-session-persistence', '--append-system-prompt', SIDE_CHAT_BOUNDARY] : shouldResume ? ['--resume', sessionId] : ['--session-id', sessionId]),
      ...(options?.teamWorker ? [
        '--agent-id', `${options.teamWorker.name}@${options.teamWorker.teamName}`,
        '--agent-name', options.teamWorker.name,
        '--team-name', options.teamWorker.teamName,
        '--parent-session-id', options.teamWorker.parentSessionId,
        // The member process already runs on its approved provider; a preset's
        // pinned provider must not reroute the member's own model again.
        '--agents', JSON.stringify({ [options.teamWorker.name]: { ...options.teamWorker.agentDefinition, description: 'Approved team member', prompt: options.teamWorker.systemPrompt, model: options?.model, provider: undefined, tools: options.teamWorker.tools } }),
        '--agent', options.teamWorker.name,
        ...(Array.isArray(options.teamWorker.agentDefinition?.disallowedTools) && options.teamWorker.agentDefinition.disallowedTools.length
          ? ['--disallowedTools', options.teamWorker.agentDefinition.disallowedTools.join(',')]
          : []),
        ...(typeof options.teamWorker.agentDefinition?.maxTurns === 'number'
          ? ['--max-turns', String(options.teamWorker.agentDefinition.maxTurns)]
          : []),
        ...(options.teamWorker.tools && !options.teamWorker.tools.includes('*')
          ? ['--tools', [...new Set([...options.teamWorker.tools, 'SendMessage', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate'])].join(',')]
          : []),
      ] : []),
      ...worktreeArgs,
      ...additionalDirectories.flatMap(directory => ['--add-dir', directory]),
      '--replay-user-messages',
      ...this.getRuntimeArgs(options),
      ...this.getPermissionArgs(options?.permissionMode, dangerousMode),
    ]
    return cliCommand ? [...cliCommand, ...args] : this.resolveCliArgs(args)
  }

  // A prewarm can be resolving settings long before it owns a registered CLI.
  async withRewindGuard<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
    if (this.starting.has(sessionId) || this.rewinding.has(sessionId)) {
      throw ApiError.conflict('Session startup or rewind is already in progress.')
    }
    this.rewinding.add(sessionId)
    try {
      return await run()
    } finally {
      this.rewinding.delete(sessionId)
    }
  }

  async startSession(
    sessionId: string,
    workDir: string,
    sdkUrl: string,
    options?: SessionStartOptions,
  ): Promise<void> {
    options?.startupSignal?.throwIfAborted()
    if (this.rewinding.has(sessionId) || Array.from(this.pendingExits.get(sessionId) ?? []).some(exit => exit.blocksStartup)) {
      throw new ConversationStartupError('The session is still rewinding.', 'CLI_SESSION_CONFLICT', true)
    }
    const side = isSideChatId(sessionId) ? getSideChat(sessionId) : undefined
    const admission = side && !side.closed && !side.started && !this.sessions.has(sessionId)
      ? captureSideChatStartup(side, workDir)
      : undefined
    this.starting.set(sessionId, (this.starting.get(sessionId) ?? 0) + 1)
    try {
      admission?.assertCurrent()
      await this.startSessionWithRuntime(sessionId, workDir, sdkUrl, options, admission)
    } catch (error) {
      if (admission && !side?.started) await admission.release()
      throw error
    } finally {
      const count = this.starting.get(sessionId)!
      if (count === 1) this.starting.delete(sessionId)
      else this.starting.set(sessionId, count - 1)
    }
  }

  private async startSessionWithRuntime(
    sessionId: string,
    workDir: string,
    sdkUrl: string,
    options?: SessionStartOptions,
    admission?: ReturnType<typeof captureSideChatStartup>,
    resolvedRuntime?: ResolvedCliRuntime,
  ): Promise<void> {
    const signal = options?.startupSignal
    signal?.throwIfAborted()
    const revoked = this.revokedProviderSessions.get(sessionId)
    if (revoked && !await waitForMigrationExit(revoked.drained)) {
      throw new ConversationStartupError('The previous provider process has not exited.', 'CLI_SESSION_CONFLICT')
    }
    migrationMaintenance.assertAvailable()
    if (this.deletedSessions.has(sessionId)) {
      throw new ConversationStartupError(
        `Session was deleted before startup completed: ${sessionId}`,
        'SESSION_DELETED',
      )
    }
    if (this.sessions.has(sessionId)) return
    const side = getSideChat(sessionId)
    if (isSideChatId(sessionId) && (!side || side.closed || side.started || !admission)) {
      throw new ConversationStartupError('This temporary side chat has expired. Open a new side chat.', 'SESSION_DELETED')
    }
    // The proxy receives the CLI UUID, which carries no indication of a side chat.
    // Later requests on this binding can include previously unrecorded turns.
    let allowLocalRecording = !side && sessionService.shouldPersistSession()
    const updateRecordingPermission = (canRecordInput = true) => {
      allowLocalRecording &&= canRecordInput && sessionService.shouldPersistSession()
      return allowLocalRecording
    }
    // Re-read so an edit made outside the settings API applies to new CLIs.
    this.promptSuggestionsSettingEnabled = await new SettingsService().getNextPromptSuggestionsEnabled()
    const parentSessionId = options?.teamWorker?.parentSessionId
    const parentLaunchInfo = parentSessionId ? await sessionService.getSessionLaunchInfo(parentSessionId) : null
    if (parentLaunchInfo?.agentProfile === 'lean') {
      throw new ConversationStartupError('Agent teams are unavailable in lean sessions', 'LEAN_CAPABILITY_UNAVAILABLE')
    }
    const launchInfo = options?.teamWorker ? null : await sessionService.getSessionLaunchInfo(sessionId)
    const binding = (launchInfo ?? parentLaunchInfo)?.executionBinding
    if (binding && binding.driverId !== 'legacy-echoflow-runtime') {
      throw new ConversationStartupError(
        `This session requires the ${binding.engineId} engine. Its bound runtime is unavailable.`,
        'SESSION_ENGINE_UNAVAILABLE',
      )
    }
    const mobile = isMobileSidecar()
    if (mobile && !await sessionService.matchesMobileSessionProject(launchInfo ?? parentLaunchInfo, workDir)) {
      throw new ConversationStartupError('Mobile session project is unavailable', 'WORKDIR_INVALID')
    }
    resolvedRuntime ??= parentSessionId ? this.sessions.get(parentSessionId)?.cliRuntime : undefined
    if (!resolvedRuntime) {
      const selected = resolveClaudeCodeRuntimeId(options?.cliRuntimeId ?? launchInfo?.cliRuntimeId ?? parentLaunchInfo?.cliRuntimeId)
      // Resolve before launch mutations and keep the same command across stale-lock retries.
      resolvedRuntime = {
        cliRuntimeId: selected ?? (process.env.CLAUDE_CLI_PATH ? undefined : 'bundled'),
        command: this.resolveCliArgs([], selected),
      }
    }
    const additionalDirectories = (options?.teamWorker ? parentLaunchInfo : launchInfo)?.additionalDirectories ?? []
    if (launchInfo?.agentProfile === 'lean' && (options?.permissionMode ?? launchInfo.permissionMode) === 'plan') {
      throw new ConversationStartupError('Plan mode is unavailable in lean sessions. Choose another permission mode before continuing.', 'LEAN_CAPABILITY_UNAVAILABLE')
    }
    const shouldResume = options?.teamWorker
      ? options.teamWorker.resume === true && !!await sessionService.findSessionFile(sessionId)
      : !!launchInfo && launchInfo.transcriptMessageCount > 0
    const shouldReplacePlaceholder =
      !side && !!launchInfo && launchInfo.transcriptMessageCount === 0
    const shouldCreateWorktree =
      !!launchInfo && shouldCreateWorktreeForSessionLaunch(launchInfo)
    const hasMaterializedWorktree =
      !!launchInfo && isMaterializedWorktreeLaunch(launchInfo)

    if (this.deletedSessions.has(sessionId)) {
      throw new ConversationStartupError(
        `Session was deleted before startup completed: ${sessionId}`,
        'SESSION_DELETED',
      )
    }

    if (!fs.existsSync(workDir) || !fs.statSync(workDir).isDirectory()) {
      throw new ConversationStartupError(
        `Working directory does not exist or is not a directory: ${workDir}`,
        'WORKDIR_INVALID',
      )
    }

    // A web prewarm has no turn to reset. Keep the original snapshot and
    // any records added since the launch projection was read.
    const prewarm = options?.prewarm && shouldReplacePlaceholder && !launchInfo.repository
    if (!prewarm) sessionService.claimPlaceholder(sessionId)
    if (shouldReplacePlaceholder && !prewarm) {
      // A collaboration session is named before its first turn starts. Replacing
      // that empty launch placeholder must not erase the only title copy before
      // the CLI creates the real worktree transcript. User-initiated /clear does
      // not pass a title and therefore keeps its existing reset semantics.
      await sessionService.clearSessionTranscript(
        sessionId,
        workDir,
        undefined,
        launchInfo.customTitle,
      )
      // Replacing the empty placeholder must not erase the session's runtime
      // choice before its first turn writes a real transcript.
      if (launchInfo.runtimeProviderId !== undefined || launchInfo.runtimePreserveProvider !== undefined ||
          launchInfo.runtimeModelId || launchInfo.cliRuntimeId) {
        await sessionService.appendSessionMetadata(sessionId, {
          workDir,
          ...(launchInfo.cliRuntimeId ? { cliRuntimeId: launchInfo.cliRuntimeId } : {}),
          ...(launchInfo.runtimeProviderId !== undefined && { runtimeProviderId: launchInfo.runtimeProviderId }),
          ...(launchInfo.runtimePreserveProvider !== undefined && { runtimePreserveProvider: launchInfo.runtimePreserveProvider }),
          ...(launchInfo.runtimeAccountRevision && { runtimeAccountRevision: launchInfo.runtimeAccountRevision }),
          ...(launchInfo.runtimeModelId ? {
            runtimeModelId: launchInfo.runtimeModelId,
            ...(launchInfo.effortLevel ? { effortLevel: launchInfo.effortLevel } : {}),
            ...readRuntimeModes(launchInfo),
          } : {}),
        })
      }
    }

    let launchWorkDir = workDir
    let launchRepository = launchInfo?.repository
    if (shouldCreateWorktree && launchRepository?.worktree) {
      launchWorkDir = launchRepository.requestedWorkDir || launchRepository.repoRoot || workDir
    } else if (!shouldResume && launchRepository && !hasMaterializedWorktree) {
      const preparedWorkspace = await prepareSessionWorkspace(
        workDir,
        {
          branch: launchRepository.branch,
          worktree: false,
        },
        sessionId,
      )
      launchWorkDir = preparedWorkspace.workDir
      launchRepository = preparedWorkspace.repository
    }

    if (!shouldCreateWorktree && launchRepository?.worktree) {
      launchRepository = {
        ...launchRepository,
        worktree: false,
      }
    }

    if (!fs.existsSync(launchWorkDir) || !fs.statSync(launchWorkDir).isDirectory()) {
      throw new ConversationStartupError(
        `Working directory does not exist or is not a directory: ${launchWorkDir}`,
        'WORKDIR_INVALID',
      )
    }

    // Phone sessions must start in the verified project. After EnterWorktree
    // a desktop CLI starts where its transcript lives and re-enters the worktree.
    const cliCwd = shouldResume && !mobile && !side && !options?.teamWorker
      ? await sessionService.resolveResumeLaunchDir(sessionId, launchWorkDir)
      : launchWorkDir

    admission?.assertCurrent()
    const args = this.buildSessionCliArgs(
      sessionId,
      sdkUrl,
      shouldResume,
      options,
      launchRepository,
      launchInfo?.agentProfile ?? 'standard',
      additionalDirectories,
      resolvedRuntime.command,
    )

    console.log(
      `[ConversationService] Starting CLI for ${sessionId}, cwd: ${cliCwd} (process.cwd()=${process.cwd()}, CALLER_DIR will be pinned to workDir)`,
    )

    // IMPORTANT (Bug#5): 必须覆盖子进程继承的 CALLER_DIR / PWD。
    // preload.ts 顶层读 process.env.CALLER_DIR 并调用 process.chdir(CALLER_DIR)。
    // 在 bundled 桌面端里，Electron 启动的 server sidecar 工作目录可能是 /，agentmates-sidecar.ts
    // 在 server/cli 模式入口把 CALLER_DIR 默认设成 process.cwd()（即 '/'），
    // 随后这个 env 被完整继承到 Bun.spawn 的 CLI 子进程；即使这里显式传了
    // cwd: workDir，CLI 子进程里 preload.ts 还是会 chdir('/')，结果把
    // STATE.cwd / "Primary working directory" 打回根目录，IM 会话里 AI 感知的
    // 工作目录就变成 `/`。把 CALLER_DIR / PWD 显式覆盖成 workDir，preload.ts
    // chdir 后落到正确目录。
    //
    const sdkToken = this.getSdkTokenFromUrl(sdkUrl)
    const networkSettings = await loadNetworkSettings()
    const networkRuntimeMetadata = {
      firstTokenTimeoutDerived: false,
      streamMaxDurationDerived: false,
      toolInputDurationDerived: false,
    }
    const providerCapture: { fingerprint?: string; binding?: ProviderProcessBinding } = {}
    let childEnv: Record<string, string>
    try {
      childEnv = await this.buildChildEnv(
        cliCwd, sdkUrl, options, networkSettings, networkRuntimeMetadata, providerCapture,
      )
      // A stop, ownership change or provider revocation can land during any startup await.
      signal?.throwIfAborted()
      if (admission) await admission.verify()
      admission?.assertCurrent()
      if (this.deletedSessions.has(sessionId)) {
        throw new ConversationStartupError(
          `Session was deleted before startup completed: ${sessionId}`,
          'SESSION_DELETED',
        )
      }
      providerCapture.binding?.controller.signal.throwIfAborted()
      if (this.revokedProviderSessions.get(sessionId) !== revoked) {
        throw new ConversationStartupError('Provider changed during startup.', 'CLI_START_FAILED')
      }
      if (options?.teamWorker?.canSpawn && !options.teamWorker.canSpawn()) {
        throw new ConversationStartupError('Team launch cancelled.', 'CLI_START_FAILED')
      }
      if (revoked) delete childEnv.CLAUDE_CODE_RESUME_INTERRUPTED_TURN
      migrationMaintenance.assertAvailable()
      signal?.throwIfAborted()
      if (providerCapture.binding) providerCapture.binding.updateRecordingPermission = updateRecordingPermission
      if (!updateRecordingPermission()) {
        setEnvWithLegacyCleanup(childEnv, 'TRACE_API_CALLS', '0')
        setEnvWithLegacyCleanup(childEnv, 'PROMPT_SNAPSHOT', '0')
      }
    } catch (error) {
      providerCapture.binding?.controller.abort()
      throw error
    }
    if (options?.teamWorker) {
      delete childEnv.CLAUDE_CODE_SUBAGENT_MODEL
      delete childEnv.CLAUDE_CODE_EFFORT_LEVEL
      delete childEnv.CLAUDE_CODE_RESUME_INTERRUPTED_TURN
      childEnv.ECHOFLOW_TEAM_WORKER = '1'
      childEnv.ECHOFLOW_TEAM_WORKER_PRESET_TYPE = typeof options.teamWorker.agentDefinition?.agentType === 'string' ? options.teamWorker.agentDefinition.agentType : options.teamWorker.name
      childEnv.ECHOFLOW_TEAM_WORKER_PRESET_SOURCE = typeof options.teamWorker.agentDefinition?.source === 'string' ? options.teamWorker.agentDefinition.source : 'flagSettings'
      childEnv.ECHOFLOW_TEAM_WORKER_OMIT_CLAUDE_MD = options.teamWorker.agentDefinition?.omitClaudeMd === true ? '1' : '0'
      childEnv.ECHOFLOW_TRANSCRIPT_ENTRYPOINT = 'claude-desktop-team-worker'
    }
    if (side) {
      delete childEnv.CLAUDE_CODE_RESUME_INTERRUPTED_TURN
      delete childEnv.CLAUDE_CODE_DIAGNOSTICS_FILE
    }
    const usesOfficialOAuth = childEnv.CLAUDE_CODE_ENTRYPOINT === 'claude-desktop'
    if (!hahaOAuthService.syncDesktopOAuthEnv(childEnv)) {
      providerCapture.binding?.controller.abort()
      throw new ConversationStartupError('Claude OAuth login changed during startup.', 'CLI_START_FAILED')
    }

    let proc: SessionProcess['proc']
    // Another start registered a CLI for this session while this one was
    // awaiting. Overwriting the entry would leave that process running with
    // no owner, so retire it the way a runtime restart does (approved team
    // members keep running) and continue with this newer start.
    const registered = this.sessions.get(sessionId)
    if (registered) {
      console.warn(
        `[ConversationService] Replacing CLI pid ${registered.proc.pid} for ${sessionId}: a newer start reached spawn`,
      )
      this.stopSession(sessionId, { keepTeamWorkers: true })
    }
    try {
      admission?.claimForSpawn()
      proc = Bun.spawn(args, buildConversationCliSpawnOptions(cliCwd, childEnv))
      if (side) side.started = true
    } catch (spawnErr) {
      providerCapture.binding?.controller.abort()
      void diagnosticsService.recordEvent({
        type: 'cli_spawn_failed',
        severity: 'error',
        sessionId,
        summary: spawnErr instanceof Error ? spawnErr.message : String(spawnErr),
        details: {
          workDir,
          permissionMode: options?.permissionMode || 'default',
          providerId: options?.providerId ?? null,
          model: options?.model ?? null,
          error: spawnErr,
        },
      })
      throw new ConversationStartupError(
        `Failed to spawn CLI in ${cliCwd}: ${
          spawnErr instanceof Error ? spawnErr.message : String(spawnErr)
        }`,
        'CLI_SPAWN_FAILED',
      )
    }

    let resolveSdkAttached: (() => void) | null = null
    const sdkAttached = new Promise<void>((resolve) => {
      resolveSdkAttached = resolve
    })
    const session: SessionProcess = {
      releaseSideChatInput: admission?.release,
      proc,
      cliRuntime: resolvedRuntime,
      teamWorker: options?.teamWorker,
      outputCallbacks: [],
      workDir: launchWorkDir,
      permissionMode: options?.permissionMode || 'default',
      providerId: options?.providerId,
      runtimeSelection: options?.model ? {
        providerId: options.providerId ?? null, modelId: options.model,
        ...(options.effort ? { effortLevel: options.effort } : {}),
        ...readRuntimeModes(options),
      } : undefined,
      providerConfigFingerprint: providerCapture.fingerprint,
      providerBinding: providerCapture.binding,
      updateRecordingPermission,
      ...(typeof options?.providerId === 'string' && {
        providerAuth: {
          baseUrl: childEnv.ANTHROPIC_BASE_URL ?? '',
          apiKey: childEnv.ANTHROPIC_API_KEY ?? '',
          authToken: childEnv.ANTHROPIC_AUTH_TOKEN ?? '',
        },
      }),
      networkRoutingFingerprint: networkRoutingFingerprint(networkSettings, childEnv),
      networkDerivedFirstTokenTimeout: networkRuntimeMetadata.firstTokenTimeoutDerived,
      networkDerivedStreamMaxDuration: networkRuntimeMetadata.streamMaxDurationDerived,
      networkDerivedToolInputDuration: networkRuntimeMetadata.toolInputDurationDerived,
      sdkToken,
      sdkSocket: null,
      seenSdkMessageUuids: new Set<string>(),
      sdkAttached,
      resolveSdkAttached,
      pendingOutbound: [],
      startupPending: true,
      startupExitCode: null,
      stdoutLines: [],
      stderrLines: [],
      outputDrain: Promise.resolve(),
      sdkMessages: [],
      sdkMessageBytes: 0,
      initMessage: null,
      usesOfficialOAuth,
      officialOAuth: childEnv.CLAUDE_CODE_OAUTH_TOKEN ? {
        accessToken: childEnv.CLAUDE_CODE_OAUTH_TOKEN,
        grantId: childEnv.ECHOFLOW_CLAUDE_OAUTH_GRANT_ID,
        accountUuid: childEnv.CLAUDE_CODE_ACCOUNT_UUID,
      } : undefined,
      pendingPermissionRequests: new Map(),
      autoResolvedRequestIds: new Set(),
      pendingControlRequests: new Map(),
      lean: launchInfo?.agentProfile === 'lean',
    }
    this.sessions.set(sessionId, session)
    if (session.providerBinding) {
      session.providerBinding.onRevoke = () => this.retireRevokedProvider(sessionId, session)
    }
    this.syncPromptSuggestions(sessionId)

    session.outputDrain = Promise.all([
      this.readProcessOutputStream(sessionId, proc.stdout, 'stdout'),
      this.readProcessOutputStream(sessionId, proc.stderr, 'stderr'),
    ]).then(() => undefined)

    void proc.exited.then((code) => {
      void session.releaseSideChatInput?.()
      session.browser?.lifetime.abort()
      session.providerBinding?.controller.abort()
      void this.handleProcessExit(sessionId, proc, code)
    }, () => {
      // A failed exit observation must not be mistaken for an exited process.
      session.browser?.lifetime.abort()
      session.providerBinding?.controller.abort()
    })

    const STARTUP_GRACE_MS = 3000
    const retireStartup = () => {
      if (this.sessions.get(sessionId) === session) this.stopSession(sessionId, { keepTeamWorkers: true })
    }
    const wakeStartup = () => session.resolveSdkAttached?.()
    signal?.addEventListener('abort', wakeStartup, { once: true })
    if (signal?.aborted) wakeStartup()
    let startupGraceTimer: ReturnType<typeof setTimeout> | undefined
    let earlyExitCode: number | null
    try {
      earlyExitCode = await Promise.race([
        proc.exited,
        session.sdkAttached.then(() => null),
        new Promise<null>((resolve) =>
          startupGraceTimer = setTimeout(() => resolve(null), STARTUP_GRACE_MS),
        ),
      ])
    } catch (error) {
      retireStartup()
      throw error
    } finally {
      if (startupGraceTimer) clearTimeout(startupGraceTimer)
      signal?.removeEventListener('abort', wakeStartup)
    }
    if (signal?.aborted) {
      retireStartup()
      signal.throwIfAborted()
    }

    const currentSession = this.sessions.get(sessionId)
    if (!currentSession && this.revokedProviderSessions.get(sessionId) !== revoked) {
      throw new ConversationStartupError('Provider binding expired during startup.', 'CLI_START_FAILED')
    }
    // A stop or replacement retired this startup while the SDK was attaching.
    if (currentSession !== session) return

    const startupExitCode = earlyExitCode ?? session.startupExitCode
    if (startupExitCode !== null) {
      if (session.requestedStop) return
      await this.waitForProcessOutputDrain(session)
      if (this.sessions.get(sessionId) !== session) return
      const startupError = this.buildStartupError(sessionId, startupExitCode)
      this.clearSessionAutoAnswerWaits(session)
      this.detachSession(sessionId, session)
      signal?.throwIfAborted()

      if (!side && this.clearStaleLock(sessionId)) {
        console.log(
          `[ConversationService] Removed stale lock for ${sessionId}, retrying...`,
        )
        return this.startSessionWithRuntime(sessionId, workDir, sdkUrl, options, admission, resolvedRuntime)
      }

      console.error(
        `[ConversationService] CLI exited with code ${startupExitCode} for ${sessionId}: ${startupError.message}`,
      )
      void diagnosticsService.recordEvent({
        type: 'cli_start_failed',
        severity: 'error',
        sessionId,
        summary: startupError.message,
        details: {
          code: startupError.code,
          exitCode: startupExitCode,
          retryable: startupError.retryable,
          workDir: launchWorkDir,
          permissionMode: options?.permissionMode || 'default',
          providerId: options?.providerId ?? null,
          model: options?.model ?? null,
          capturedOutput: this.buildCapturedProcessOutputDetail(session),
          sdkMessages: this.summarizeSdkMessages(session.sdkMessages),
        },
      })
      throw startupError
    }

    session.startupPending = false
    // A strict stop retains the CLI in sessions until exit and EOF. Registration
    // alone no longer grants a late SDK attachment permission to publish startup.
    const canPublishStartup = () => this.sessions.get(sessionId) === session && !session.stopping
    if (!canPublishStartup()) return

    const shouldPersistRuntimeMetadata =
      options?.providerId !== undefined ||
      options?.runtimePreserveProvider !== undefined ||
      !!options?.model ||
      !!options?.effort ||
      options?.persistCliRuntimeId === true
    if (!options?.teamWorker && (shouldReplacePlaceholder || !launchInfo || shouldPersistRuntimeMetadata)) {
      // A cancelled restart still owns this process while the metadata write drains.
      signal?.addEventListener('abort', retireStartup, { once: true })
      try {
        // system/init may already have moved the session into its worktree.
        const metadataWorkDir = this.getSessionWorkDir(sessionId) || launchWorkDir
        await sessionService.appendSessionMetadata(sessionId, {
          workDir: metadataWorkDir,
          additionalDirectories,
          customTitle: prewarm ? null : launchInfo?.customTitle ?? null,
          repository: launchRepository,
          permissionMode: options?.permissionMode || launchInfo?.permissionMode,
          ...(options?.providerId !== undefined
            ? { runtimeProviderId: options.providerId }
            : {}),
          ...(options?.runtimePreserveProvider !== undefined && { runtimePreserveProvider: options.runtimePreserveProvider }),
          ...(options?.runtimeAccountRevision && { runtimeAccountRevision: options.runtimeAccountRevision }),
          ...(options?.model ? { runtimeModelId: options.model } : {}),
          ...(options?.effort ? { effortLevel: options.effort } : {}),
          ...readRuntimeModes(options ?? {}),
          ...(options?.persistCliRuntimeId && options.cliRuntimeId
            ? { cliRuntimeId: resolvedRuntime.cliRuntimeId }
            : {}),
        }, undefined, prewarm ? 'prewarm' : undefined)
        // If init moved it during the write, restore init's cwd and drop the placeholder.
        signal?.throwIfAborted()
        if (!canPublishStartup()) return
        const initWorkDir = this.getSessionWorkDir(sessionId)
        if (initWorkDir && initWorkDir !== metadataWorkDir) {
          await sessionService.appendSessionMetadata(sessionId, { workDir: initWorkDir })
          signal?.throwIfAborted()
          if (!canPublishStartup()) return
          await sessionService.deletePlaceholderSessionFiles(sessionId, initWorkDir)
        }
      } catch (error) {
        signal?.throwIfAborted()
        throw error
      } finally {
        signal?.removeEventListener('abort', retireStartup)
      }
    }

    signal?.throwIfAborted()
    if (!canPublishStartup()) return
    console.log(`[ConversationService] CLI started successfully for ${sessionId}`)
    for (const listener of this.teamRuntimeListeners) {
      try {
        listener.sessionStarted?.(sessionId, { isTeamWorker: Boolean(options?.teamWorker) })
      } catch (error) {
        console.error('[ConversationService] Team runtime start hook failed', error)
      }
    }
  }

  addTeamRuntimeListener(listener: TeamRuntimeListener): () => void {
    this.teamRuntimeListeners.add(listener)
    return () => this.teamRuntimeListeners.delete(listener)
  }

  onOutput(sessionId: string, callback: (msg: any) => void): void {
    const session = this.sessions.get(sessionId)
    if (session) {
      session.outputCallbacks.push(callback)
    }
  }

  clearOutputCallbacks(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (session) {
      session.outputCallbacks = []
    }
  }

  removeOutputCallback(sessionId: string, callback: (msg: any) => void): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    session.outputCallbacks = session.outputCallbacks.filter((entry) => entry !== callback)
  }

  getRecentSdkMessages(sessionId: string): any[] {
    return [...(this.sessions.get(sessionId)?.sdkMessages ?? [])]
  }

  getSessionInitMessage(sessionId: string): any | null {
    return this.sessions.get(sessionId)?.initMessage ?? null
  }

  supportsExpertise(sessionId: string): boolean {
    const session = this.sessions.get(sessionId)
    return session?.cliRuntime?.cliRuntimeId === 'bundled' && !session.lean && !session.teamWorker && !isMobileSidecar()
  }

  private trackInputChannel(sessionId: string, session: SessionProcess) {
    let socket = session.sdkSocket
    return () => {
      // An offline turn can queue or pick up its first connection. Once it has
      // a writer, losing that writer must never turn it into a queued send.
      socket ??= session.sdkSocket
      return this.sessions.get(sessionId) === session && session.sdkSocket === socket
    }
  }

  async sendMessage(
    sessionId: string,
    content: string,
    attachments?: AttachmentRef[],
    options?: SendMessageOptions,
  ): Promise<boolean> {
    const session = this.sessions.get(sessionId)
    if (!session || migrationMaintenance.isActive) return false
    const ownsChannel = this.trackInputChannel(sessionId, session)
    const canRecordInput = sessionService.shouldPersistSession()
    const expertise = parseExpertiseSelection(options?.expertise)
    if (options?.expertise !== undefined && (!expertise || options.synthetic || !this.supportsExpertise(sessionId))) {
      throw new ApiError(409, 'Expertise requires the bundled standard CLI.', 'EXPERTISE_UNAVAILABLE')
    }
    sessionService.claimPlaceholder(sessionId)
    const selection = session.cliRuntime?.cliRuntimeId === 'bundled' && !session.lean && !session.teamWorker && !options?.synthetic
      ? options?.selectedCommand
      : undefined
    const userContent = await this.buildUserContent(content, sessionId, attachments, selection)
    if (migrationMaintenance.isActive || !ownsChannel()) return false
    if (!await this.refreshNetworkEnvironmentBeforeTurn(sessionId, session, ownsChannel) || !ownsChannel()) return false
    let applyKeyRefresh: (() => void) | undefined
    if (session.providerBinding) {
      if (!options?.synthetic && !session.providerTurnPending && !session.providerRunActive) {
        applyKeyRefresh = await session.providerBinding.prepareKeyRefresh()
      }
    } else if (!await this.refreshProviderCredentialsBeforeTurn(sessionId, session, ownsChannel)) {
      return false
    }
    if (!ownsChannel()) return false
    if (!await this.refreshOfficialOAuthToken(sessionId, session) || !ownsChannel()) return false
    if (options?.browserSessions && options.messageUuid && !options.synthetic &&
        !session.lean && !session.teamWorker && session.cliRuntime?.cliRuntimeId === 'bundled') {
      const sessions = options.browserSessions
      if (session.browser && session.browser.sessions !== sessions) return false
      session.browser ??= { sessions, lifetime: new AbortController() }
      const owner = session.browser.lifetime.signal
      await sessions.prepareClaude(sessionId, owner, async spec => {
        const response = await this.requestControl(sessionId, {
          subtype: 'mcp_set_servers', scope: 'echoflow-browser',
          servers: spec ? { [spec.name]: { type: 'http', url: spec.url, headers: spec.headers } } : {},
        }, 10_000, owner, () => ownsChannel() && (options.canSend?.() ?? true))
        if (!response.errors || Object.keys(response.errors).length > 0) {
          throw new Error('Browser MCP registration failed')
        }
      })
    }
    // Building attachments and refreshing network settings or credentials
    // can all suspend this call. Stop may revoke the owning desktop turn while
    // one of those awaits is pending, so check ownership at the last possible
    // point before writing the user message to the SDK socket.
    if (options?.beforeSend && (!ownsChannel() || !await options.beforeSend())) return false
    if (migrationMaintenance.isActive || (options?.canSend && !options.canSend())) return false
    if (!ownsChannel() || session.providerBinding?.controller.signal.aborted) return false
    if (options?.requireConnected && !session.sdkSocket) return false
    if (this.syncOfficialOAuth(sessionId, session) !== 'ready') return false
    // A queued input can reach the proxy or generate an SDK retry after retention is restored.
    const updateRecordingPermission = session.updateRecordingPermission ?? session.providerBinding?.updateRecordingPermission
    updateRecordingPermission?.(canRecordInput)
    if (session.providerBinding) {
      // A queued input can join an existing run. Commit the key only at an idle
      // boundary, and assume consumption even if the socket throws after writing.
      if (!session.providerTurnPending && !session.providerRunActive) applyKeyRefresh?.()
      session.providerTurnPending = true
    }
    const sent = this.sendSdkMessage(sessionId, {
      type: 'user',
      ...(options?.messageUuid ? { uuid: options.messageUuid } : {}),
      message: {
        role: 'user',
        content: userContent,
      },
      parent_tool_use_id: null,
      session_id: '',
      ...(options?.synthetic ? { isSynthetic: true } : {}),
      ...(typeof options?.planExecution === 'boolean' && !options.synthetic && isPlanExecutionContent(userContent)
        ? { planExecution: options.planExecution } : {}),
      ...(options?.ultracode === true && !options.synthetic ? { ultracode: true } : {}),
      ...(expertise && { expertise }),
    })
    if (sent && !options?.synthetic && this.sessions.get(sessionId) === session) {
      if (session.browser && options?.messageUuid && options.browserSessions === session.browser.sessions) {
        session.browser.sessions.submitted(sessionId, session.browser.lifetime.signal, options.messageUuid)
      }
      this.revokedProviderSessions.delete(sessionId)
    }
    if (sent) options?.onCommitted?.()
    return sent
  }

  private async refreshProviderCredentialsBeforeTurn(
    sessionId: string,
    session: SessionProcess,
    ownsChannel: () => boolean,
  ): Promise<boolean> {
    if (!session.providerId || !session.providerAuth) return true
    let env: Record<string, string>
    try {
      env = await this.providerService.getProviderRuntimeEnv(session.providerId)
    } catch {
      // A removed provider must not silently switch this session to another one.
      return ownsChannel()
    }
    if (!ownsChannel()) return false
    // A credential saved for a new address must never reach the old endpoint.
    if ((env.ANTHROPIC_BASE_URL ?? '') !== session.providerAuth.baseUrl) return true
    const apiKey = env.ANTHROPIC_API_KEY ?? ''
    const authToken = env.ANTHROPIC_AUTH_TOKEN ?? ''
    if (apiKey === session.providerAuth.apiKey && authToken === session.providerAuth.authToken) return true
    const sent = this.sendSdkMessage(sessionId, {
      type: 'update_environment_variables',
      variables: { ANTHROPIC_API_KEY: apiKey, ANTHROPIC_AUTH_TOKEN: authToken },
    })
    if (!sent || !ownsChannel()) return false
    session.providerAuth = { ...session.providerAuth, apiKey, authToken }
    return true
  }

  private async refreshNetworkEnvironmentBeforeTurn(
    sessionId: string,
    session: SessionProcess,
    ownsChannel = this.trackInputChannel(sessionId, session),
  ): Promise<boolean> {
    // The session may pin a provider whose proxy override diverges from the
    // global network settings; the hot update must keep honoring it.
    const sessionProvider = session.providerBinding ?? (session.providerId
      ? await this.providerService.getProvider(session.providerId).catch(() => null)
      : null)
    const settings = resolveProviderNetworkSettings(
      await loadNetworkSettings(),
      sessionProvider?.proxy,
    )
    const baseEnv = await getProcessEnvWithTerminalShellEnvironment()
    const networkEnv = buildNetworkEnvironment(settings, baseEnv)
    const fingerprint = networkRoutingFingerprint(settings, {
      ...baseEnv,
      ...networkEnv,
    })

    if (!ownsChannel()) return false
    if (!session.networkRoutingFingerprint) {
      session.networkRoutingFingerprint = fingerprint
      return true
    }
    if (session.networkRoutingFingerprint === fingerprint) return true

    const noProxy = networkEnv.no_proxy || networkEnv.NO_PROXY || ''
    const variables: Record<string, string> = {
      ...networkEnv,
      NO_PROXY: noProxy,
      no_proxy: noProxy,
    }
    if (session.networkDerivedFirstTokenTimeout) {
      variables.CLAUDE_STREAM_FIRST_TOKEN_TIMEOUT_MS = networkEnv.API_TIMEOUT_MS
    }
    // The CLI re-reads this per request, so the fix for #1307 must reach a
    // session that is already running — otherwise the user sees the 600s error,
    // raises the timeout, retries in the same conversation and hits it again.
    if (session.networkDerivedStreamMaxDuration) {
      variables.CLAUDE_STREAM_MAX_DURATION_MS = String(
        resolveStreamMaxDurationMs(networkEnv.API_TIMEOUT_MS),
      )
    }

    if (session.networkDerivedToolInputDuration) {
      variables.CLAUDE_STREAM_TOOL_INPUT_MAX_DURATION_MS = String(
        resolveStreamToolInputDurationMs(networkEnv.API_TIMEOUT_MS),
      )
    }

    const sent = this.sendSdkMessage(sessionId, {
      type: 'update_environment_variables',
      variables,
    })
    if (!sent || !ownsChannel()) return false
    session.networkRoutingFingerprint = fingerprint
    return true
  }

  respondToPermission(
    sessionId: string,
    requestId: string,
    allowed: boolean,
    rule?: string,
    updatedInput?: Record<string, unknown>,
    denyMessage?: string,
    permissionUpdates?: unknown[],
    automaticQuestionAnswer = false,
    contentBlocks?: UserContentBlock[],
    requestInstanceId?: string,
  ): boolean {
    // Legacy direct responses may carry explicit permission updates without a
    // tracked prompt. A retired or ambiguous worker ID must never fall through.
    const owner = this.pendingPermissionOwner(sessionId, requestId, requestInstanceId, true)
    if (!owner) return false
    return this.sendOwnedPermissionResponse(owner, requestId, allowed, rule, updatedInput,
      denyMessage, permissionUpdates, automaticQuestionAnswer, contentBlocks)
  }

  // Stop and the automatic timer already run on the exact SDK owner.
  private sendOwnedPermissionResponse(
    { sessionId, session }: { sessionId: string; session: SessionProcess },
    requestId: string,
    allowed: boolean,
    rule?: string,
    updatedInput?: Record<string, unknown>,
    denyMessage?: string,
    permissionUpdates?: unknown[],
    automaticQuestionAnswer = false,
    contentBlocks?: UserContentBlock[],
  ): boolean {
    if (this.sessions.get(sessionId) !== session || session.autoResolvedRequestIds?.has(requestId)) return false
    const pendingRequest = session.pendingPermissionRequests.get(requestId)
    if (session.permissionResponseRequestIds?.has(requestId)) {
      if (pendingRequest) throw new Error('Permission response outcome is uncertain; automatic resubmission is blocked')
      return false
    }

    const payload = {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: requestId,
        response: allowed
          ? {
              behavior: 'allow',
              updatedInput: pendingRequest?.toolName === 'AskUserQuestion' && !automaticQuestionAnswer
                ? stripAutomaticQuestionMarker(updatedInput ?? {})
                : updatedInput ?? {},
              ...(contentBlocks?.length ? { contentBlocks } : {}),
              ...(Array.isArray(permissionUpdates) && permissionUpdates.length > 0
                ? { updatedPermissions: permissionUpdates }
                : rule === 'always' && pendingRequest
                ? {
                    updatedPermissions: [
                      ...normalizeSessionPermissionUpdates(
                        pendingRequest.permissionSuggestions,
                        pendingRequest.toolName,
                      ),
                    ],
                  }
                : {}),
            }
          : {
              behavior: 'deny',
              // No `interrupt`: the denial travels back to the model as a
              // tool_result so it can acknowledge the rejection and stop on its
              // own. Aborting the turn instead (#1051) kept the model from ever
              // seeing the denial, so a rejected tool ended the turn silently.
              // REJECT_MESSAGE carries the "STOP and wait for the user"
              // instruction that the abort used to enforce; 'User denied via UI'
              // was a debug string the model had no way to act on.
              // ExitPlanMode is the exception — rejecting it means "keep
              // planning", so the model is told to revise rather than stop.
              message: buildDenyMessage(pendingRequest?.toolName, denyMessage),
              ...(contentBlocks?.length ? { contentBlocks } : {}),
            },
      },
    }
    session.permissionResponseRequestIds ??= new Set()
    session.permissionResponseRequestIds.add(requestId)
    const question = pendingRequest?.toolName === 'AskUserQuestion' ? pendingRequest : undefined
    if (question) this.cancelQuestionCountdown(question)
    else this.clearAutoAnswerWait(pendingRequest)
    const stillCurrent = () => this.sessions.get(sessionId) === session &&
      session.pendingPermissionRequests.get(requestId) === pendingRequest
    try {
      if (!stillCurrent()) return false
      // A plan transition can replace the CLI immediately. A queued decision
      // would be lost with that process, so require a live SDK for this tool.
      const offlinePlan = pendingRequest?.toolName === 'ExitPlanMode' &&
        (!session.sdkSocket || session.proc?.exitCode != null)
      // A thrown send keeps the claim. A definitive refusal permits a manual
      // retry, but must not restart the automatic countdown.
      if (offlinePlan || !this.sendSdkMessage(sessionId, payload)) {
        // A terminal delivered inside send already retired this ID.
        if (stillCurrent()) {
          session.permissionResponseRequestIds.delete(requestId)
        }
        return false
      }
      // A synchronous SDK response or cancellation already notified the clients.
      if (pendingRequest && !session.pendingPermissionRequests.has(requestId)) return false
      if (stillCurrent() && session.pendingPermissionRequests.delete(requestId)) powerActivityClock.changed()
      return true
    } finally {
      // A synchronous terminal or replacement during send wins over this update.
      if (question && stillCurrent()) {
        this.publishAutoQuestionDeadline(sessionId, session, requestId, question)
      }
    }
  }

  async materializePermissionAttachments(
    sessionId: string,
    attachments?: AttachmentRef[],
  ): Promise<UserContentBlock[]> {
    if (!attachments?.length) return []
    const materialized = await this.materializeAttachments(sessionId, attachments)
    const blocks: UserContentBlock[] = [...materialized.imageBlocks]
    for (const metadataText of materialized.imageMetadataTexts) {
      blocks.push({ type: 'text', text: metadataText })
    }
    for (const filePath of materialized.paths) {
      blocks.push({ type: 'text', text: `[Image source: ${filePath}]` })
    }
    if (!blocks.length) throw new Error('Failed to materialize attached images')
    return blocks
  }

  async setPermissionMode(sessionId: string, mode: string, timeoutMs = 10_000): Promise<boolean> {
    if (mode === 'plan' && (await sessionService.getSessionLaunchInfo(sessionId))?.agentProfile === 'lean') throw new Error('Plan mode is unavailable in lean sessions. Choose another permission mode.')
    if (!this.sessions.has(sessionId)) return false
    this.trackPendingPermissionModeChange(sessionId, mode, 1)

    let confirmationSettled = false
    let confirmationTimeout: ReturnType<typeof setTimeout> | undefined
    let handleOutput: ((msg: any) => void) | undefined
    let rejectConfirmation: ((reason?: unknown) => void) | undefined
    const cleanupConfirmation = () => {
      if (confirmationTimeout !== undefined) clearTimeout(confirmationTimeout)
      if (handleOutput) this.removeOutputCallback(sessionId, handleOutput)
    }
    const cancelConfirmation = (reason: unknown) => {
      if (confirmationSettled) return
      confirmationSettled = true
      cleanupConfirmation()
      rejectConfirmation?.(reason)
    }
    const confirmation = new Promise<void>((resolve, reject) => {
      rejectConfirmation = reject
      handleOutput = (msg: any) => {
        if (
          msg?.type !== 'system' ||
          msg.subtype !== 'status' ||
          msg.permissionMode !== mode
        ) {
          return
        }

        confirmationSettled = true
        cleanupConfirmation()
        resolve()
      }
      this.onOutput(sessionId, handleOutput)
    })
    // requestControl can reject before the confirmation promise is awaited.
    // Attach a handler immediately so a later confirmation timeout is never unhandled.
    void confirmation.catch(() => undefined)

    try {
      const startedAt = Date.now()
      await this.requestControl(sessionId, {
        subtype: 'set_permission_mode',
        mode,
      }, timeoutMs)
      if (!confirmationSettled) {
        const remainingMs = Math.max(1, timeoutMs - (Date.now() - startedAt))
        confirmationTimeout = setTimeout(() => {
          cancelConfirmation(new Error(`Timed out waiting for permission mode confirmation: ${mode}`))
        }, remainingMs)
      }
      await confirmation

      return this.sessions.has(sessionId)
    } catch (err) {
      cancelConfirmation(err)
      throw err
    } finally {
      this.trackPendingPermissionModeChange(sessionId, mode, -1)
    }
  }

  recordSessionPermissionMode(sessionId: string, mode: string): boolean {
    const session = this.sessions.get(sessionId)
    if (!session) return false
    session.permissionMode = mode
    return true
  }

  // Workers can outlive their lead and each other. A collision stays ambiguous
  // on the lead even if just one of the original requests survives.
  private recordPermissionOwner(sessionId: string, session: SessionProcess, requestId: string, request: TrackedPermissionRequest): void {
    const leadId = session.teamWorker?.parentSessionId ?? sessionId
    const lead = this.sessions.get(leadId)
    if (session.teamWorker && lead) {
      const relayed = lead.relayedPermissionIds ??= new Set()
      if (relayed.has(requestId)) request.ambiguousOnLead = true
      relayed.add(requestId)
    }
    for (const [id, peer] of this.sessions) {
      if (peer === session || (id !== leadId && peer.teamWorker?.parentSessionId !== leadId)) continue
      const other = peer.pendingPermissionRequests.get(requestId)
      if (other) other.ambiguousOnLead = true
      if (other || peer.permissionResponseRequestIds?.has(requestId)) request.ambiguousOnLead = true
    }
  }

  // undefined means absent, null means the ID cannot safely identify a holder.
  private pendingPermissionOwner(sessionId: string, requestId: string, requestInstanceId?: string, allowUnregistered = false) {
    const lead = this.sessions.get(sessionId)
    const local = lead?.pendingPermissionRequests.get(requestId)
    if (local?.ambiguousOnLead && !lead?.teamWorker) return null
    let owner = lead && local ? { sessionId, session: lead } : undefined
    let retired = !owner && lead?.permissionResponseRequestIds?.has(requestId)
    for (const [id, child] of this.sessions) {
      if (child.teamWorker?.parentSessionId !== sessionId) continue
      const request = child.pendingPermissionRequests.get(requestId)
      if (request) {
        if (owner || request.ambiguousOnLead) return null
        owner = { sessionId: id, session: child }
      } else if (child.permissionResponseRequestIds?.has(requestId)) {
        retired = true
      }
    }
    if (!owner && allowUnregistered && lead && requestInstanceId === undefined) owner = { sessionId, session: lead }
    if (!owner) return undefined
    if (retired || (owner.session === lead && lead.relayedPermissionIds?.has(requestId))) return null
    if (requestInstanceId !== undefined &&
        owner.session.pendingPermissionRequests.get(requestId)?.requestInstanceId !== requestInstanceId) return undefined
    return owner
  }

  getPendingPermissionToolName(sessionId: string, requestId: string, requestInstanceId?: string): string | undefined {
    const owner = this.pendingPermissionOwner(sessionId, requestId, requestInstanceId)
    return owner?.session.pendingPermissionRequests.get(requestId)?.toolName
  }

  hasPendingPermissionRequest(sessionId: string, requestId: string): boolean {
    return this.pendingPermissionOwner(sessionId, requestId) !== undefined
  }

  isPermissionResponsePending(sessionId: string, requestId: string): boolean {
    const owner = this.pendingPermissionOwner(sessionId, requestId)
    return owner === null || owner?.session.permissionResponseRequestIds?.has(requestId) === true
  }

  /**
   * In-process main-loop model switch via the SDK set_model control request.
   * Only the model name changes — provider env is fixed at process spawn, so
   * this is only valid when the target model belongs to the session's current
   * provider. The ack resolves before the CLI's next API request is built, so
   * sending this while the CLI is blocked on a permission decision is
   * race-free (unlike sending it after the allow response).
   */
  async setModel(sessionId: string, model: string, timeoutMs = 10_000, signal?: AbortSignal): Promise<boolean> {
    const session = this.sessions.get(sessionId)
    if (signal && !session?.sdkSocket) throw new ControlRequestNotSentError('Model control channel is offline')
    if (!session) return false
    await this.requestControl(sessionId, {
      subtype: 'set_model',
      model,
    }, timeoutMs, signal)
    if (this.sessions.get(sessionId) !== session) return false
    session.runtimeSelection = { ...session.runtimeSelection, providerId: session.providerId ?? null, modelId: model }
    return true
  }

  getSessionCliRuntimeId(sessionId: string): ClaudeCodeRuntimeId | undefined {
    return this.sessions.get(sessionId)?.cliRuntime.cliRuntimeId
  }

  /** The process's acknowledged runtime, unaffected by a queued next-turn selection. */
  getSessionRuntimeSelection(sessionId: string): SessionRuntimeSelection | undefined {
    const session = this.sessions.get(sessionId)
    if (!session) return undefined
    const modelId = session.runtimeSelection?.modelId ?? session.initMessage?.model
    if (typeof modelId !== 'string' || !modelId) return undefined
    return { ...session.runtimeSelection, providerId: session.providerId ?? null, modelId }
  }

  setMaxThinkingTokens(sessionId: string, maxThinkingTokens: number | null): boolean {
    return this.sendSdkMessage(sessionId, {
      type: 'control_request',
      request_id: crypto.randomUUID(),
      request: {
        subtype: 'set_max_thinking_tokens',
        max_thinking_tokens: maxThinkingTokens,
      },
    })
  }

  /**
   * Next-prompt suggestions cost one extra model request per turn, so the CLI
   * only generates them while the user setting is on and a client that can
   * show them (the desktop composer) is watching the session. IM adapters,
   * the phone app and team workers never trigger the extra request.
   */
  setPromptSuggestionClientPresent(sessionId: string, present: boolean): void {
    if (present) this.promptSuggestionClientSessions.add(sessionId)
    else this.promptSuggestionClientSessions.delete(sessionId)
    this.syncPromptSuggestions(sessionId)
  }

  async refreshPromptSuggestionsSetting(): Promise<void> {
    this.promptSuggestionsSettingEnabled = await new SettingsService().getNextPromptSuggestionsEnabled()
    for (const sessionId of this.sessions.keys()) {
      this.syncPromptSuggestions(sessionId)
    }
  }

  private syncPromptSuggestions(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    const enabled = this.promptSuggestionsSettingEnabled &&
      !session.teamWorker &&
      this.promptSuggestionClientSessions.has(sessionId)
    if ((session.promptSuggestionsEnabled ?? false) === enabled) return
    session.promptSuggestionsEnabled = enabled
    this.sendSdkMessage(sessionId, {
      type: 'control_request',
      request_id: crypto.randomUUID(),
      request: { subtype: 'set_prompt_suggestions', enabled },
    })
  }

  setMaxThinkingTokensForActiveSessions(maxThinkingTokens: number | null): number {
    let sent = 0
    for (const sessionId of this.getActiveSessions()) {
      if (this.setMaxThinkingTokens(sessionId, maxThinkingTokens)) {
        sent += 1
      }
    }
    return sent
  }

  sendInterrupt(sessionId: string, plan?: TeamPlanRecord | 'lead-only'): boolean {
    const send = (subtype: 'interrupt' | 'team_plan_pause') => this.sendSdkMessage(sessionId, {
      type: 'control_request', request_id: crypto.randomUUID(), request: { subtype },
    })
    // Replacing the lead must not mark independent workers as user-stopped.
    if (plan === 'lead-only') return Boolean(this.sessions.get(sessionId)?.sdkSocket) && send('interrupt')
    if (plan && plan.sessionId !== sessionId) return false
    const exits = new Map<string, Promise<void>>()
    const pauseWrites: Promise<void>[] = []
    // A legacy Stop has no explicit target. Capture only the approvals that
    // already own a launch here, before the previous stop finishes draining.
    const startups = new Set<TeamPlanRecord>()
    if (plan?.state === 'launching') startups.add(plan)
    const interrupt: TeamInterrupt = {
      plan,
      cancelStartup: current => { if (!plan) startups.add(current) },
      trackPause: write => { pauseWrites.push(write) },
      stopWorker: (id, memberId, planId) => {
        const exit = exits.get(id) ?? this.stopSessionAndWait(id, undefined, {
          requireExit: true, keepTeamWorkers: true, worker: { parentSessionId: sessionId, memberId, planId },
        })
        exits.set(id, exit)
        return exit
      },
    }
    // Stop ends all team activity immediately, but an approved team that is
    // already working is paused rather than destroyed: the runtime marks its
    // members as user-stopped before their processes die, and a later message
    // from the lead or the user resumes each member from its own transcript.
    let pausedTeam = false
    for (const listener of this.teamRuntimeListeners) {
      try {
        if (listener.leadInterrupted?.(sessionId, interrupt) === true) pausedTeam = true
      } catch (error) {
        console.error('[ConversationService] Team runtime interrupt hook failed', error)
      }
    }
    if (!plan) {
      for (const [childId, child] of this.sessions) {
        if (child.teamWorker?.parentSessionId === sessionId) interrupt.stopWorker(childId, child.teamWorker.memberId, child.teamWorker.planId)
      }
    }
    // A subsequent launch reads the roster as soon as the stop has drained.
    const draining = Promise.allSettled([...exits.values(), ...pauseWrites])
    const stop = (this.teamStopOperations.get(sessionId) ?? Promise.resolve()).then(async () => {
      const results = await draining
      if (startups.size) {
        const runtime = await import('./teamPlanRuntime.js')
        for (const plan of startups) {
          await runtime.stopTeamPlanRuntimesForParent(sessionId, { pauseReleased: true, plan })
        }
      }
      const failed = results.find(result => result.status === 'rejected')
      if (failed) throw failed.reason
    }).catch(error => {
      console.error('[ConversationService] Failed to revoke interrupted team launch', error)
    }).finally(() => {
      if (this.teamStopOperations.get(sessionId) === stop) this.teamStopOperations.delete(sessionId)
    })
    this.teamStopOperations.set(sessionId, stop)
    // A paused team's lead also holds the mail its members sent before the
    // Stop until the user speaks again; acting on it would start lead turns,
    // and restart members, that the user just stopped.
    return send(pausedTeam ? 'team_plan_pause' : 'interrupt')
  }

  async waitForTeamWorkersStopped(sessionId: string): Promise<void> {
    await this.teamStopOperations.get(sessionId)
  }

  private isControlChannelReady(session: SessionProcess): boolean {
    return Boolean(session.sdkSocket)
  }

  private async waitForControlChannelReady(
    sessionId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const startedAt = Date.now()

    while (Date.now() - startedAt < timeoutMs) {
      if (signal?.aborted) throw controlRequestAbortReason(signal)
      const session = this.sessions.get(sessionId)
      if (!session) {
        throw new Error('CLI session is not running')
      }
      if (this.isControlChannelReady(session)) {
        return
      }
      await waitForControlPoll(CONTROL_READY_POLL_MS, signal)
    }

    throw new Error('Timed out waiting for CLI control channel to become ready')
  }

  async requestPromptOptimization(sessionId: string, prompt: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted()
    const owner = this.sessions.get(sessionId)
    const socket = owner?.sdkSocket
    if (!owner || !socket || owner.startupPending || owner.proc?.exitCode != null) {
      throw new ApiError(409, 'CLI control channel is not ready', 'PROMPT_OPTIMIZE_NOT_READY')
    }
    const id = crypto.randomUUID()
    const ownsChannel = () => this.sessions.get(sessionId) === owner && owner.sdkSocket === socket
    let sent = false
    const cancel = () => {
      if (!sent || !ownsChannel()) return
      sent = false
      // Cancellation is specific to this fork. Never enqueue it on a replacement socket.
      try {
        this.sendSdkMessage(sessionId, {
          type: 'control_request', request_id: PROMPT_CONTROL_PREFIX + crypto.randomUUID(),
          request: { subtype: 'cancel_optimize_prompt', request_id: id },
        })
      } catch { /* A disconnected owner can no longer confirm cancellation. */ }
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const result = await this.requestControl(sessionId, {
        subtype: 'optimize_prompt', request_id: id, prompt,
      }, PROMPT_OPTIMIZE_TIMEOUT_MS, signal, () => {
        sent = ownsChannel() && !signal.aborted
        return sent
      })
      signal.throwIfAborted()
      if (!ownsChannel()) throw ApiError.conflict('CLI session changed during draft optimization')
      if (typeof result.optimizedPrompt !== 'string') throw new Error('Invalid draft control response')
      return result.optimizedPrompt
    } catch (error) {
      if (error instanceof ControlRequestOutcomeUnknownError) cancel()
      throw error
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }

  /** Resolve the same trusted executable and managed login as chat without creating a session. */
  async preparePromptOptimizeCli(runtime?: ClaudeCodeRuntimeId) {
    const command = this.resolveCliArgs([], resolveClaudeCodeRuntimeId(runtime) ?? 'bundled')
    const network = buildNetworkEnvironment(await loadNetworkSettings())
    const auth = await hahaOAuthService.prepareDesktopOAuthEnv()
    if (!auth.CLAUDE_CODE_OAUTH_TOKEN) {
      throw new ApiError(401, 'Sign in to Claude to optimize a draft', 'PROMPT_OPTIMIZE_AUTH')
    }
    return { command, env: { ...auth, ...network } }
  }

  async requestControl(
    sessionId: string,
    request: Record<string, unknown>,
    timeoutMs = 10_000,
    signal?: AbortSignal,
    canSend?: () => boolean,
    beforeSend?: () => Promise<boolean>,
    onScheduledDispatch?: (owner: ScheduledTaskProcess) => void,
  ): Promise<Record<string, unknown>> {
    const isModelChange = request.subtype === 'set_model'
    // A Stop can arrive between the readiness check and callback registration.
    // The plan owner may retry only when no model frame reached the SDK.
    const beforeWriteError = (reason: Error) => isModelChange
      ? new ControlRequestNotSentError(reason.message)
      : reason
    if (signal?.aborted) throw beforeWriteError(controlRequestAbortReason(signal))
    const owner = this.sessions.get(sessionId)
    if (!owner) throw new ControlRequestNotSentError('CLI session is not running')
    const modelSocket = isModelChange ? owner.sdkSocket : undefined

    const deadline = Date.now() + timeoutMs
    const remainingBudget = () => {
      if (signal?.aborted) throw beforeWriteError(controlRequestAbortReason(signal))
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new ControlRequestNotSentError('Timed out before sending ' + String(request.subtype ?? 'control'))
      return remaining
    }
    try {
      await this.waitForControlChannelReady(sessionId, timeoutMs, signal)
    } catch (error) {
      throw beforeWriteError(error instanceof Error ? error : new Error(String(error)))
    }
    const session = this.sessions.get(sessionId)
    if (!session || session !== owner || !session.sdkSocket || (modelSocket && session.sdkSocket !== modelSocket)) {
      throw new ControlRequestNotSentError('CLI session is not running')
    }
    const socket = session.sdkSocket
    const delivery = request.subtype === 'enqueue_session_message' || request.subtype === 'enqueue_scheduled_task'
      ? request.subtype : undefined
    const isDraft = request.subtype === 'optimize_prompt'
    const needsLogin = Boolean(session.officialOAuth) && (
      delivery !== undefined || isDraft || request.subtype === 'side_question' || request.subtype === 'send_agent_message' ||
      (request.subtype === 'get_context_usage' && request.estimateOnly !== true)
    )
    const checkAdmission = () => {
      remainingBudget()
      if ((canSend && !canSend()) || this.sessions.get(sessionId) !== session || session.sdkSocket !== socket ||
          (isModelChange && (migrationMaintenance.isActive || session.proc?.exitCode != null))) {
        throw new ControlRequestNotSentError('CLI session is not running')
      }
      if (needsLogin && this.syncOfficialOAuth(sessionId, session) !== 'ready') {
        throw new Error('Claude OAuth is unavailable for this delivery')
      }
      remainingBudget()
    }
    if (request.subtype === 'enqueue_scheduled_task') {
      // Scheduled work starts a user turn through the control channel. A live
      // CLI must receive changed provider proxy/timeouts just like sendMessage.
      // Refresh before the durable delivery receipt, and recheck ownership after
      // the asynchronous settings read so cancellation cannot enqueue stale work.
      if (signal?.aborted) throw controlRequestAbortReason(signal)
      if (canSend && !canSend()) throw new Error('Scheduled delivery was cancelled')
      if (!await this.refreshNetworkEnvironmentBeforeTurn(sessionId, session)) {
        throw new Error('CLI session is not running')
      }
      if (signal?.aborted) throw controlRequestAbortReason(signal)
      if (this.sessions.get(sessionId) !== session || (canSend && !canSend())) {
        throw new Error('Scheduled delivery was cancelled')
      }
    }
    if (needsLogin) {
      remainingBudget()
      if (!await this.refreshOfficialOAuthToken(sessionId, session)) {
        throw new Error('Claude OAuth login is unavailable for this session')
      }
    }
    if (beforeSend) {
      checkAdmission()
      if (!await beforeSend()) {
        throw new Error(request.subtype === 'enqueue_session_message'
          ? 'Session message changed before delivery' : 'Scheduled task changed before delivery')
      }
    }
    const responseTimeoutMs = remainingBudget()
    if (isDraft && session.promptControl) throw ApiError.conflict('Draft optimization is already in progress')
    const requestId = (isDraft ? PROMPT_CONTROL_PREFIX : '') + crypto.randomUUID()
    return new Promise((resolve, reject) => {
      let settled = false
      let sentToRuntime = false
      let timeout: ReturnType<typeof setTimeout>

      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        signal?.removeEventListener('abort', handleAbort)
        if (isDraft) delete session.promptControl
        else session.outputCallbacks = session.outputCallbacks.filter((entry) => entry !== handleOutput)
        session.pendingControlRequests?.delete(requestId)
        fn()
      }

      const interrupted = (reason: Error) => {
        if (isModelChange) {
          finish(() => reject(sentToRuntime
            ? new ControlRequestOutcomeUnknownError('set_model', reason)
            : new ControlRequestNotSentError(reason.message)))
          return
        }
        if (sentToRuntime && isDraft && !signal?.aborted) {
          finish(() => reject(new ControlRequestOutcomeUnknownError('optimize_prompt', reason)))
          return
        }
        finish(() => reject(sentToRuntime && delivery
          ? new ControlRequestOutcomeUnknownError(delivery, reason)
          : reason))
      }
      const handleAbort = () => interrupted(controlRequestAbortReason(signal!))

      const handleOutput = (msg: any) => {
        if (
          msg?.type !== 'control_response' ||
          msg.response?.request_id !== requestId
        ) {
          return
        }

        if (msg.response.subtype === 'error') {
          finish(() => reject(new Error(String(msg.response.error || 'Control request failed'))))
          return
        }
        if (isModelChange && msg.response.subtype !== 'success') {
          finish(() => reject(new ControlRequestOutcomeUnknownError('set_model')))
          return
        }
        if (isDraft && msg.response.subtype !== 'success') {
          finish(() => reject(new Error('Invalid draft control response')))
          return
        }

        const result = msg.response.response
        // Older CLIs can acknowledge the queue by request ID alone. Consumption
        // must identify the durable message, even when the control ID matches.
        if (delivery && (
          (result?.status !== 'queued' && result?.status !== 'consumed') ||
          (result.status === 'consumed' && !result.message_id) ||
          (result.message_id !== undefined && result.message_id !== request.message_id)
        )) {
          finish(() => reject(new ControlRequestOutcomeUnknownError(delivery)))
          return
        }
        finish(() => resolve(result && typeof result === 'object' ? result : {}))
      }

      timeout = setTimeout(() => {
        const subtype = String(request.subtype ?? 'control')
        const error = new Error('Timed out waiting for ' + subtype + ' response')
        finish(() => reject(sentToRuntime ? new ControlRequestOutcomeUnknownError(subtype, error) : error))
      }, responseTimeoutMs)
      if (isDraft) session.promptControl = { id: requestId, receive: handleOutput, interrupt: interrupted }
      else session.outputCallbacks.push(handleOutput)
      const pendingControlRequests = session.pendingControlRequests ?? new Map<string, (reason: Error) => void>()
      session.pendingControlRequests = pendingControlRequests
      pendingControlRequests.set(requestId, interrupted)
      signal?.addEventListener('abort', handleAbort, { once: true })
      if (signal?.aborted) {
        handleAbort()
        return
      }
      try {
        // Never buffer a control frame for a later connection after its caller has given up.
        checkAdmission()
        // Pin the writer after the last admission check. A throwing socket can
        // still have delivered the frame, and a replacement may reuse sessionId.
        if (delivery === 'enqueue_scheduled_task' && onScheduledDispatch) {
          if (session.proc.exitCode != null || session.scheduledTaskLifetime?.signal.aborted) {
            finish(() => reject(new Error('CLI session is not running')))
            return
          }
          if (!session.scheduledTaskLifetime) {
            const lifetime = new AbortController()
            session.scheduledTaskLifetime = lifetime
            void Promise.all([session.proc.exited, session.outputDrain]).then(
              () => lifetime.abort(),
              error => console.error('[ConversationService] Scheduled CLI exit unconfirmed', error),
            )
          }
          const isCurrent = () => this.sessions.get(sessionId) === session && session.proc.exitCode == null
          onScheduledDispatch({ isCurrent, drained: session.scheduledTaskLifetime.signal })
          // The synchronous observer may revoke admission or replace this CLI.
          if (settled) return
          if (!isCurrent()) throw new Error('CLI session is not running')
          checkAdmission()
        }
        sentToRuntime = true
        const accepted = this.sendSdkMessage(sessionId, { type: 'control_request', request_id: requestId, request })
        if (isModelChange && !accepted) {
          finish(() => reject(new ControlRequestNotSentError('Model control frame was not accepted')))
        } else if (delivery && !accepted) {
          const label = delivery === 'enqueue_scheduled_task' ? 'Scheduled task' : 'Session message'
          finish(() => reject(new Error(label + ' control frame was not accepted')))
        }
      } catch (error) {
        interrupted(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId)
  }

  /** Team workers report through their lead: their requests already count there. */
  isTeamWorkerSession(sessionId: string): boolean {
    return Boolean(this.sessions.get(sessionId)?.teamWorker)
  }

  getSessionWorkDir(sessionId: string): string {
    const session = this.sessions.get(sessionId)
    return session?.workDir || ''
  }

  updateSessionWorkDir(sessionId: string, workDir: string): void {
    const session = this.sessions.get(sessionId)
    if (!session || !workDir.trim()) return
    session.workDir = workDir
  }

  getSessionPermissionMode(sessionId: string): string {
    const session = this.sessions.get(sessionId)
    return session?.permissionMode || 'default'
  }

  getPendingPermissionRequests(sessionId: string, includeInstanceId = false): PendingPermissionRequest[] {
    const session = this.sessions.get(sessionId)
    const pending = session ? [...session.pendingPermissionRequests] : []
    // A worker can still own an approval between lead processes.
    for (const child of this.sessions.values()) {
      if (child.teamWorker?.parentSessionId === sessionId) pending.push(...child.pendingPermissionRequests)
    }
    return pending.map(([requestId, request]) => ({
      requestId,
      ...(includeInstanceId && request.requestInstanceId && { requestInstanceId: request.requestInstanceId }),
      ...(request.agentId ? { agentId: request.agentId } : {}),
      toolName: request.toolName,
      ...(request.toolUseId ? { toolUseId: request.toolUseId } : {}),
      input: request.input,
      ...(request.description ? { description: request.description } : {}),
      ...(request.displayName ? { displayName: request.displayName } : {}),
      ...(request.autoAnswerDeadline !== undefined ? { autoAnswerDeadline: request.autoAnswerDeadline } : {}),
    }))
  }

  authorizeSdkConnection(
    sessionId: string,
    token: string | null | undefined,
  ): boolean {
    const session = this.sessions.get(sessionId)
    return Boolean(session && token && token === session.sdkToken)
  }

  attachSdkConnection(
    sessionId: string,
    socket: SdkSocket,
  ): boolean {
    const session = this.sessions.get(sessionId)
    if (!session) return false

    if (session.sdkSocket !== socket) session.promptControl?.interrupt(new Error('CLI control channel changed'))
    session.sdkSocket = socket
    while (session.pendingOutbound.length > 0) {
      const pending = session.pendingOutbound.shift()
      if (!pending) continue
      if (typeof pending !== 'string') {
        const status = session.officialOAuth?.grantId === pending.grantId
          ? this.syncOfficialOAuth(sessionId, session) : 'unavailable'
        if (status === 'unavailable') {
          // The server already committed this turn while disconnected. Settle it
          // through the existing result channel, leaving stop/cancel frames usable.
          this.notifyOutputCallbacks(sessionId, session.outputCallbacks, {
            type: 'result', subtype: 'error', is_error: true, session_id: sessionId,
            result: 'Claude OAuth login is unavailable. The queued message was not sent.',
            usage: { input_tokens: 0, output_tokens: 0 },
          })
          if (this.sessions.get(sessionId) !== session || session.sdkSocket !== socket) return false
          continue
        }
        if (status === 'unsynced') {
          session.pendingOutbound.unshift(pending)
          this.detachSdkConnection(sessionId, socket)
          return false
        }
      }
      const line = typeof pending === 'string' ? pending : pending.line
      if (socket.send(line) === 0) {
        // The SDK did not accept this frame. Preserve ordering for the same
        // process on reattach. Never requeue an ambiguous thrown write.
        session.pendingOutbound.unshift(pending)
        this.detachSdkConnection(sessionId, socket)
        return false
      }
    }
    session.resolveSdkAttached?.()
    session.resolveSdkAttached = null
    return true
  }

  detachSdkConnection(
    sessionId: string,
    socket: SdkSocket,
  ): void {
    const session = this.sessions.get(sessionId)
    if (session?.sdkSocket === socket) {
      session.sdkSocket = null
      session.promptControl?.interrupt(new Error('CLI control channel disconnected'))
    }
  }

  /**
   * CLI 的 WebSocketTransport 在每次重连成功后会把它的整个发送缓冲区重放一遍，
   * 并且明确假定「The server deduplicates by UUID」
   * （src/cli/transports/WebSocketTransport.ts:204）。这个契约以前没有实现：
   * 笔记本睡眠导致连接断开后（该 transport 有专门的睡眠检测，会无限重置重连预算），
   * CLI 重连时会把最多 1000 条**早已完成**的消息重新推上来，server 原样转发给前端，
   * 前端便把一整轮结束很久的对话当成实时输出重新渲染一遍 —— 表现为满屏「已思考」。
   *
   * 只有带 uuid 的消息才会进入 CLI 的重放缓冲（同文件 write()），所以这里也只按
   * uuid 判重；没有 uuid 的消息（如 control_request）本就不会被重放，照常处理。
   */
  private isReplayedSdkMessage(session: SessionProcess, msg: any): boolean {
    const uuid = typeof msg?.uuid === 'string' ? msg.uuid : ''
    if (!uuid) return false

    // 会话对象并非只有 startSession 一条构造路径，缺字段时按空集合起步而不是抛错。
    const seen = session.seenSdkMessageUuids ?? new Set<string>()
    session.seenSdkMessageUuids = seen
    if (seen.has(uuid)) return true

    if (seen.size >= MAX_SEEN_SDK_MESSAGE_UUIDS) {
      // Set 保持插入顺序，最早进来的就是最该淘汰的。
      const oldest = seen.values().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
    seen.add(uuid)
    return false
  }

  handleSdkPayload(
    sessionId: string,
    rawPayload: string,
    options?: HandleSdkPayloadOptions,
  ): void {
    const session = this.sessions.get(sessionId)
    if (!session) return

    const lines = rawPayload
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)

    for (const line of lines) {
      try {
        const msg = JSON.parse(line)
        if (this.isReplayedSdkMessage(session, msg)) continue
        if (session.browser) {
          const { sessions, lifetime } = session.browser
          if (msg?.type === 'system' && msg.subtype === 'input_turn_start' && Array.isArray(msg.message_uuids)) {
            sessions.onClaudeInput(sessionId, lifetime.signal, msg.message_uuids)
          } else if (msg?.type === 'result' || (msg?.type === 'system' && msg.subtype === 'session_state_changed' && msg.state === 'idle')) {
            sessions.end(sessionId, lifetime.signal)
          }
        }
        if (session.providerBinding) {
          // An idle frame can precede consumption of a submitted input. Conversely,
          // a result can arrive while the CLI is still running background work.
          if (msg?.type === 'system' && msg.subtype === 'session_state_changed') {
            if (msg.state === 'running') session.providerRunActive = true
            if (msg.state === 'idle') session.providerRunActive = false
          }
          if (msg?.type === 'system' && msg.subtype === 'input_turn_start') session.providerTurnPending = true
          if (msg?.type === 'result') session.providerTurnPending = false
        }
        if (msg?.type === 'system' && msg.subtype === 'prompt_suggestion_activity') {
          const activity = SDKPromptSuggestionActivityMessageSchema().safeParse(msg)
          if (activity.success) {
            this.trackPromptSuggestionActivity(session, activity.data.generation_id, activity.data.active)
          }
          continue
        }
        if (
          msg?.type === 'system' &&
          msg.subtype === 'api_retry' &&
          Number(msg.error_status) === 401
        ) {
          this.recoverOfficialOAuthAfter401(sessionId, session)
        }
        const permissionRequest = msg?.type === 'control_request' &&
          msg.request?.subtype === 'can_use_tool' && typeof msg.request_id === 'string'
        if (permissionRequest) {
          if (session.permissionResponseRequestIds?.has(msg.request_id)) continue
          // The SDK correlation ID can recur. Assign one server instance before
          // admission, retention and projection to the worker's lead.
          msg.request.request_instance_id = crypto.randomUUID()
          if (options?.canAcceptPermissionRequest?.(msg) === false) {
            // Only the SDK that presented the request can receive this refusal.
            this.sendOwnedPermissionResponse({ sessionId, session }, msg.request_id, false)
            continue
          }
          if (this.sessions.get(sessionId) !== session) continue
        }
        if (msg?.type === 'control_response') {
          const id = msg.response?.request_id
          if (typeof id === 'string' && id.startsWith(PROMPT_CONTROL_PREFIX)) {
            if (session.promptControl?.id === id) session.promptControl.receive(msg)
            continue
          }
          if (typeof msg.response?.response?.optimizedPrompt === 'string') continue
        }
        this.retainSdkMessage(session, msg, Buffer.byteLength(line, 'utf-8'))
        const sdkError = this.extractSdkErrorEvent(msg)
        const canRecordRetry = sdkError?.type === 'sdk_api_retry'
          ? session.updateRecordingPermission ?? session.providerBinding?.updateRecordingPermission ??
            (() => !isSideChatId(sessionId) && sessionService.shouldPersistSession())
          : undefined
        if (sdkError && (!canRecordRetry || canRecordRetry())) {
          void diagnosticsService.recordEvent({
            type: sdkError.type,
            ...(canRecordRetry && { canWrite: canRecordRetry }),
            // A retry the CLI is still attempting is a recoverable state, not an error; the
            // exhausted request is recorded separately as an error.
            severity: sdkError.type === 'sdk_api_retry' ? 'info' : 'error',
            sessionId,
            summary: sdkError.summary,
            details: sdkError.details,
          })
          const trace = canRecordRetry && beginProviderTrace(sessionId, canRecordRetry)
          if (trace) {
            void traceCaptureService.recordEvent({
              ...trace,
              phase: 'api_retry',
              severity: 'warning',
              title: 'API request retry',
              message: sdkError.summary,
              metadata: sdkError.details,
            }).catch(() => {})
          }
        }
        if (msg?.type === 'system' && msg.subtype === 'init') {
          void session.releaseSideChatInput?.()
          session.releaseSideChatInput = undefined
          session.initMessage = msg
        }
        if (permissionRequest) {
          const request: TrackedPermissionRequest = {
            requestInstanceId: msg.request.request_instance_id,
            toolName:
              typeof msg.request.tool_name === 'string'
                ? msg.request.tool_name
                : 'Unknown',
            agentId: session.teamWorker ? `${session.teamWorker.name}@${session.teamWorker.teamName}` : typeof msg.request.agent_id === 'string' && msg.request.agent_id.trim()
              ? msg.request.agent_id.trim()
              : undefined,
            toolUseId:
              typeof msg.request.tool_use_id === 'string' && msg.request.tool_use_id.trim()
                ? msg.request.tool_use_id
                : undefined,
            input: stripAutomaticQuestionMarker(
              msg.request.input && typeof msg.request.input === 'object'
                ? (msg.request.input as Record<string, unknown>)
                : {},
            ),
            description:
              typeof msg.request.description === 'string' && msg.request.description.trim()
                ? msg.request.description
                : undefined,
            displayName: session.teamWorker ? session.teamWorker.name :
              typeof msg.request.display_name === 'string' && msg.request.display_name.trim()
                ? msg.request.display_name.trim()
                : undefined,
            permissionSuggestions: Array.isArray(msg.request.permission_suggestions)
              ? msg.request.permission_suggestions
              : undefined,
            autoAnswerCreatedAt: Date.now(),
          }
          const previous = session.pendingPermissionRequests.get(msg.request_id)
          if (previous) request.ambiguousOnLead = previous.ambiguousOnLead
          else this.recordPermissionOwner(sessionId, session, msg.request_id, request)
          // Refresh the input (invalidating old attachments), but a replay of
          // the same question cannot start another automatic submission.
          if (previous?.autoAnswerCancelled && request.toolName === 'AskUserQuestion') {
            request.autoAnswerCancelled = true
            request.autoAnswerDeadline = null
            msg.request.auto_answer_deadline = null
          }
          if (session.teamWorker) {
            msg.request.agent_id = request.agentId
            msg.request.display_name = request.displayName
          }
          // Abort listeners can synchronously submit the previous decision.
          session.pendingPermissionRequests.set(msg.request_id, request)
          this.clearAutoAnswerWait(previous)
          if (this.sessions.get(sessionId) !== session || session.pendingPermissionRequests.get(msg.request_id) !== request) continue
          powerActivityClock.changed()
          void this.scheduleAutoQuestionAnswer(sessionId, session, msg.request_id, request)
          this.notifyWorkerLead(session, msg)
        }
        if (msg?.type === 'control_cancel_request' || msg?.type === 'control_response') {
          const id = msg.type === 'control_response' && typeof msg.response?.request_id === 'string'
            ? msg.response.request_id : msg.request_id
          // Only the server's pending record can identify the prompt that ended.
          delete msg.request_instance_id
          if (typeof id === 'string') {
            const retired = this.retirePermissionRequest(session, id)
            if (retired) {
              const instance = retired.requestInstanceId
              if (instance) msg.request_instance_id = instance
              // Only the decision belongs to the lead, never answer text or images.
              const behavior = msg.response?.response?.behavior
              this.notifyWorkerLead(session, {
                type: msg.type,
                ...(instance && { request_instance_id: instance }),
                ...(msg.type === 'control_response' && (behavior === 'allow' || behavior === 'deny')
                  ? { response: { subtype: 'success', request_id: id, response: { behavior } } }
                  : { request_id: id }),
              })
            } else if (!session.teamWorker && session.permissionResponseRequestIds?.has(id)) {
              // The lead already announced the decision. Workers still need
              // their own callback to update the team's approval snapshot.
              continue
            }
          }
        }
        this.notifyOutputCallbacks(sessionId, session.outputCallbacks, msg)
      } catch {
        console.warn(
          `[ConversationService] Ignoring malformed SDK payload for ${sessionId}`,
        )
      }
    }
  }

  hasPromptSuggestionPowerActivity(): boolean {
    return this.promptSuggestionWorkOwners.size > 0
  }

  private trackPromptSuggestionActivity(session: SessionProcess, generationId: string, active: boolean): void {
    if (session.promptSuggestionExited || session.proc.exitCode != null) return
    if (!session.promptSuggestionGenerations) {
      if (!active) return
      session.promptSuggestionGenerations = new Set()
      void session.proc.exited.then(() => {
        session.promptSuggestionExited = true
        session.promptSuggestionGenerations?.clear()
        if (this.promptSuggestionWorkOwners.delete(session)) powerActivityClock.changed()
      }, () => {})
    }
    const generations = session.promptSuggestionGenerations
    if (active) {
      if (generations.has(generationId)) return
      generations.add(generationId)
      this.promptSuggestionWorkOwners.add(session)
    } else {
      if (!generations.delete(generationId)) return
      if (generations.size === 0) this.promptSuggestionWorkOwners.delete(session)
    }
    powerActivityClock.changed()
  }

  private notifyOutputCallbacks(
    sessionId: string,
    callbacks: Array<(msg: any) => void>,
    message: any,
  ): void {
    for (const callback of [...callbacks]) {
      try {
        callback(message)
      } catch (error) {
        console.warn(
          `[ConversationService] Output callback failed for ${sessionId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      }
    }
  }

  private retainSdkMessage(
    session: SessionProcess,
    message: any,
    rawBytes: number,
  ): void {
    const retainedMessage = rawBytes <= MAX_CAPTURED_SDK_MESSAGE_BYTES
      ? message
      : this.compactSdkMessageForRetention(message, rawBytes)
    const retainedBytes = this.capturedSdkMessageBytes(retainedMessage)
    let totalBytes = session.sdkMessageBytes
      ?? session.sdkMessages.reduce(
        (total, existing) => total + this.capturedSdkMessageBytes(existing),
        0,
      )

    session.sdkMessages.push(retainedMessage)
    totalBytes += retainedBytes
    while (
      session.sdkMessages.length > MAX_CAPTURED_SDK_MESSAGES
      || totalBytes > MAX_CAPTURED_SDK_TOTAL_BYTES
    ) {
      const removed = session.sdkMessages.shift()
      if (removed === undefined) break
      totalBytes -= this.capturedSdkMessageBytes(removed)
    }
    session.sdkMessageBytes = Math.max(0, totalBytes)
  }

  private capturedSdkMessageBytes(message: any): number {
    return Buffer.byteLength(JSON.stringify(message), 'utf-8')
  }

  private compactSdkMessageForRetention(message: any, originalBytes: number): Record<string, unknown> {
    if (!message || typeof message !== 'object') {
      return { type: 'unknown', truncated: true, originalBytes }
    }

    const compact: Record<string, unknown> = {
      type: typeof message.type === 'string' ? message.type : 'unknown',
      truncated: true,
      originalBytes,
    }
    if (typeof message.subtype === 'string') compact.subtype = message.subtype
    if (typeof message.is_error === 'boolean') compact.is_error = message.is_error
    if (typeof message.isApiErrorMessage === 'boolean') {
      compact.isApiErrorMessage = message.isApiErrorMessage
    }
    for (const field of ['status', 'error', 'result'] as const) {
      const value = this.truncateSdkDiagnosticText(message[field])
      if (value !== undefined) compact[field] = value
    }
    if (Array.isArray(message.errors)) {
      compact.errors = message.errors
        .slice(0, 5)
        .map((value: unknown) => this.truncateSdkDiagnosticText(value))
        .filter((value: string | undefined): value is string => value !== undefined)
    }

    const assistantText = this.extractAssistantText(message)
    if (assistantText) {
      compact.message = {
        content: [{
          type: 'text',
          text: this.truncateSdkDiagnosticText(assistantText),
        }],
      }
    } else {
      const messageText = this.truncateSdkDiagnosticText(message.message)
      if (messageText !== undefined) compact.message = messageText
    }
    return compact
  }

  private truncateSdkDiagnosticText(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined
    if (Buffer.byteLength(value, 'utf-8') <= MAX_CAPTURED_SDK_DIAGNOSTIC_TEXT_BYTES) {
      return value
    }
    const prefixBytes = Buffer.from(
      value.slice(0, MAX_CAPTURED_SDK_DIAGNOSTIC_TEXT_BYTES),
      'utf-8',
    )
    const truncated = prefixBytes
      .subarray(0, MAX_CAPTURED_SDK_DIAGNOSTIC_TEXT_BYTES)
      .toString('utf-8')
      .replace(/\uFFFD$/, '')
    return `${truncated}\n[truncated]`
  }

  private cancelPendingControlRequests(
    session: SessionProcess,
    reason = new Error('CLI session stopped'),
  ): void {
    if (session.teamWorker) {
      for (const requestId of session.pendingPermissionRequests.keys()) {
        const instance = this.retirePermissionRequest(session, requestId)?.requestInstanceId
        this.notifyWorkerLead(session, {
          type: 'control_cancel_request', request_id: requestId,
          ...(instance && { request_instance_id: instance }),
        })
      }
    }
    const pending = session.pendingControlRequests
    if (!pending || pending.size === 0) return
    for (const cancel of [...pending.values()]) {
      cancel(reason)
    }
    pending.clear()
  }

  // SDK ownership can end well before the last pipe closes. Retain one small
  // barrier per process, even across multiple replacements of the same ID.
  private trackExit(sessionId: string, session: SessionProcess): ProcessExit {
    if (session.stopping) return session.stopping
    const pending = this.pendingExits.get(sessionId) ?? new Set<ProcessExit>()
    const exit: ProcessExit = {
      pid: session.proc.pid,
      drained: Promise.all([session.proc.exited, session.outputDrain]).then(() => {}),
      blocksStartup: this.rewinding.has(sessionId),
    }
    session.stopping = exit
    pending.add(exit)
    this.pendingExits.set(sessionId, pending)
    void exit.drained.then(() => {
      exit.pid = null
      pending.delete(exit)
      if (!pending.size) this.pendingExits.delete(sessionId)
      if (this.deletedSessions.has(sessionId) && this.revokedProviderSessions.get(sessionId) === exit) {
        this.revokedProviderSessions.delete(sessionId)
      }
    }, () => {
      // A failed observation proves neither exit nor EOF. Keep the barrier.
    })
    return exit
  }

  private detachSession(sessionId: string, session: SessionProcess): ProcessExit {
    const exit = this.trackExit(sessionId, session)
    if (this.sessions.get(sessionId) === session) this.sessions.delete(sessionId)
    return exit
  }

  private prepareSessionStop(session: SessionProcess): void {
    session.providerBinding?.controller.abort()
    this.cancelPendingControlRequests(session)
    this.clearSessionAutoAnswerWaits(session)
  }

  private retireRevokedProvider(sessionId: string, session: SessionProcess): void {
    if (this.sessions.get(sessionId) !== session) return
    this.revokedProviderSessions.set(sessionId, this.detachSession(sessionId, session))
    this.prepareSessionStop(session)
    void this.stopProcessAndWait(sessionId, session, DESKTOP_CLI_GRACEFUL_SHUTDOWN_TIMEOUT_MS)
    if (session.providerTurnPending || session.providerRunActive) {
      this.notifyOutputCallbacks(sessionId, session.outputCallbacks, {
        type: 'result', subtype: 'error', is_error: true, session_id: sessionId,
        result: 'Provider binding expired. Check the session before sending again.',
        usage: { input_tokens: 0, output_tokens: 0 },
      })
    }
  }

  /**
   * `keepTeamWorkers` is for restarting a lead's process (runtime or
   * permission change): approved team members are independent processes and
   * keep working while the lead's process is replaced.
   */
  stopSession(sessionId: string, options?: { keepTeamWorkers?: boolean }): void {
    if (!options?.keepTeamWorkers) {
      for (const [childId, child] of this.sessions) {
        if (child.teamWorker?.parentSessionId === sessionId) this.stopSession(childId)
      }
    }
    const session = this.sessions.get(sessionId)
    if (!session) {
      const side = isSideChatId(sessionId) && getSideChat(sessionId)
      if (side) void releaseSideChatInput(side)
      return
    }

    if (session.teamWorker?.planId) {
      // A synchronous lead close can precede endTeamsForParent. Keep the
      // managed worker reachable until its exit can actually be verified.
      void this.stopSessionAndWait(sessionId, undefined, { keepTeamWorkers: true, requireExit: true })
        .catch(error => console.error('[ConversationService] Worker exit unconfirmed', error))
      return
    }
    this.prepareSessionStop(session)
    this.detachSession(sessionId, session)
    this.killProcess(sessionId, session)
  }

  async stopSessionAndWait(
    sessionId: string,
    timeoutMs = DESKTOP_CLI_GRACEFUL_SHUTDOWN_TIMEOUT_MS,
    options: SessionStopOptions = {},
  ): Promise<void> {
    const { signal } = options
    signal?.throwIfAborted()
    // Cancelling one caller must not cancel escalation or make a replacement
    // the target of the old stop. The bounded cleanup owns its captured CLI.
    const cleanup = this.stopOwnedSession(sessionId, timeoutMs, options)
    if (!signal) return cleanup
    const cancelled = Promise.withResolvers<never>()
    const abort = () => cancelled.reject(controlRequestAbortReason(signal))
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    try {
      await Promise.race([cleanup, cancelled.promise])
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  private async stopOwnedSession(sessionId: string, timeoutMs: number, options: SessionStopOptions): Promise<void> {
    const session = this.sessions.get(sessionId)
    const side = !session && isSideChatId(sessionId) && getSideChat(sessionId)
    if (side) await releaseSideChatInput(side)
    const expected = options.worker
    if (session && expected && (session.teamWorker?.parentSessionId !== expected.parentSessionId ||
        session.teamWorker.memberId !== expected.memberId || session.teamWorker.planId !== expected.planId)) {
      throw new Error('Team worker changed')
    }
    const rewind = options.reason === 'rewind'
    const requireExit = rewind || options.requireExit === true
    if (!options.keepTeamWorkers) {
      for (const [childId, child] of [...this.sessions]) {
        if (child.teamWorker?.parentSessionId === sessionId && this.sessions.get(childId) === child) {
          await this.stopOwnedSession(childId, timeoutMs, options)
          if (rewind && this.sessions.get(sessionId) !== session) throw new ProcessExitUnconfirmedError(sessionId)
        }
      }
    }
    if (this.rewinding.has(sessionId)) {
      // A timed-out rewind can be retried, but a prewarm must still wait for EOF.
      for (const exit of this.pendingExits.get(sessionId) ?? []) exit.blocksStartup = true
    }
    if (session && this.sessions.get(sessionId) === session) {
      if (session.requestedStop) {
        await session.requestedStop
      } else {
        if (session.teamWorker && requireExit) session.outputCallbacks = []
        if (requireExit) this.trackExit(sessionId, session)
        else this.detachSession(sessionId, session)

        // Provider cancellation can synchronously re-enter stopSessionAndWait.
        // A process that already exited must still report its original failure.
        const live = session.proc.exitCode == null && session.proc.signalCode == null
        const stop = Promise.withResolvers<void>()
        if (requireExit && live) session.requestedStop = stop.promise
        try {
          this.prepareSessionStop(session)
          stop.resolve(this.stopProcessAndWait(sessionId, session, timeoutMs, requireExit, rewind && live))
        } catch (error) {
          stop.reject(error)
        }
        try {
          await stop.promise
        } finally {
          session.requestedStop = undefined
        }
      }
      if (this.sessions.get(sessionId) === session) this.sessions.delete(sessionId)
    }
    if (!requireExit && !expected) return
    const pending = this.pendingExits.get(sessionId)
    if (pending && !await waitForMigrationExit(Promise.all(Array.from(pending, exit => exit.drained)), timeoutMs)) {
      throw new ProcessExitUnconfirmedError(sessionId)
    }
    const current = this.sessions.get(sessionId)
    if (expected && current && current !== session) throw new Error('Team worker changed')
    if (current || this.pendingExits.has(sessionId)) throw new ProcessExitUnconfirmedError(sessionId)
  }

  stopAllSessions(): void {
    for (const sessionId of this.getActiveSessions()) {
      this.stopSession(sessionId)
    }
  }

  async stopAllSessionsAndWait(
    timeoutMs = DESKTOP_CLI_GRACEFUL_SHUTDOWN_TIMEOUT_MS,
  ): Promise<void> {
    const previous = Array.from(this.pendingExits.values()).flatMap(pending =>
      Array.from(pending, exit => waitForMigrationExit(exit.drained, timeoutMs)),
    )
    const activeSessions = Array.from(this.sessions.entries())
    for (const [sessionId, session] of activeSessions) {
      this.prepareSessionStop(session)
      this.detachSession(sessionId, session)
    }
    await Promise.all([
      ...previous,
      ...activeSessions.map(([sessionId, session]) =>
        this.stopProcessAndWait(sessionId, session, timeoutMs),
      ),
    ])
  }

  private async stopProcessAndWait(
    sessionId: string,
    session: SessionProcess,
    timeoutMs: number,
    requireExit = false,
    rewind = false,
  ): Promise<void> {
    const exit = requireExit ? session.proc.exited : session.proc.exited.catch(() => undefined)
    let exited = false
    if (rewind && session.cliRuntime?.cliRuntimeId === 'bundled' && session.sdkSocket &&
        !session.startupPending && !session.teamWorker && this.sessions.get(sessionId) === session) {
      const graceMs = Math.min(timeoutMs, 1_000)
      try {
        await this.requestControl(sessionId, { subtype: 'end_session', reason: 'rewind' }, graceMs)
        // The reply precedes CLI cleanup. Give it time to finish writing.
        exited = await waitForMigrationExit(exit, graceMs)
      } catch {
        // An older CLI may reject the request or exit before its reply arrives.
        // Only process exit below confirms shutdown.
      }
    }
    if (!exited && session.proc.exitCode == null && session.proc.signalCode == null) {
      this.killProcess(sessionId, session, 'SIGTERM')
    }

    if (!exited && !await waitForMigrationExit(exit, timeoutMs)) {
      this.killProcess(sessionId, session, 'SIGKILL')
      const killed = await waitForMigrationExit(exit, 500)
      if (requireExit && !killed) throw new ProcessExitUnconfirmedError(sessionId)
    }
    const drained = await this.waitForProcessOutputDrain(session, timeoutMs)
    if (requireExit && !drained) {
      // The CLI is dead. A retry must wait on the retained EOF barrier,
      // not address another control request to this process.
      this.detachSession(sessionId, session)
      throw new ProcessExitUnconfirmedError(sessionId)
    }
  }

  private killProcess(
    sessionId: string,
    session: SessionProcess,
    signal?: NodeJS.Signals,
  ): void {
    const platform = this.processDeps.platform ?? process.platform
    const pid = session.proc.pid
    if (platform === 'win32' && pid > 0 && session.proc.exitCode == null) {
      // Windows has no signals: proc.kill() is TerminateProcess on the CLI
      // alone. Its MCP servers (`cmd /c npx …` → node), shells and their
      // children survive it and lose the parent link that `taskkill /T`
      // follows, so the tree must be stopped while the CLI still anchors it.
      void killWindowsProcessTree(pid, {
        env: this.processDeps.env,
        spawn: this.processDeps.spawnTaskkill,
      }).then((stopped) => {
        if (stopped) return
        console.warn(
          `[ConversationService] taskkill could not stop the CLI process tree for ${sessionId}; terminating the CLI only`,
        )
        this.signalProcess(sessionId, session, signal)
      })
      return
    }
    this.signalProcess(sessionId, session, signal)
  }

  private signalProcess(
    sessionId: string,
    session: SessionProcess,
    signal?: NodeJS.Signals,
  ): void {
    try {
      session.proc.kill(signal)
    } catch (error) {
      console.warn(
        `[ConversationService] Failed to kill CLI subprocess for ${sessionId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }

  markSessionDeleted(sessionId: string): void {
    for (const childId of closeSideChatsForParent(sessionId)) this.stopSession(childId)
    this.deletedSessions.add(sessionId)
    if (this.revokedProviderSessions.get(sessionId)?.pid === null) this.revokedProviderSessions.delete(sessionId)
    this.stopSession(sessionId)
  }

  markSessionsDeleted(sessionIds: string[]): void {
    for (const sessionId of sessionIds) {
      this.markSessionDeleted(sessionId)
    }
  }

  unmarkSessionDeleted(sessionId: string): void {
    this.deletedSessions.delete(sessionId)
  }

  unmarkSessionsDeleted(sessionIds: string[]): void {
    for (const sessionId of sessionIds) {
      this.unmarkSessionDeleted(sessionId)
    }
  }

  getActiveSessions(): string[] {
    return Array.from(this.sessions.keys())
  }

  hasPendingTeamStops(): boolean { return this.teamStopOperations.size > 0 }

  getProcessIds(): number[] {
    const ids = new Set([...this.sessions.values()].map(session => session.proc.pid))
    for (const pending of this.pendingExits.values()) {
      for (const { pid } of pending) if (pid !== null) ids.add(pid)
    }
    return [...ids].filter(pid => pid > 0)
  }

  async stopForMigration(): Promise<void> {
    const sessions = [...this.sessions.entries()]
    await Promise.all(sessions.map(async ([sessionId, session]) => {
      if (session.proc.exitCode == null) {
        await this.requestControl(sessionId, { subtype: 'end_session', reason: 'data_migration' }, 10_000)
      }
      const exited = await waitForMigrationExit(session.proc.exited)
      if (!exited) throw new Error(`CLI process did not exit: ${sessionId}`)
      await session.outputDrain
      if (this.sessions.get(sessionId) === session) this.sessions.delete(sessionId)
    }))
    await Promise.all(Array.from(this.pendingExits, async ([sessionId, pending]) => {
      if (!await waitForMigrationExit(Promise.all(Array.from(pending, exit => exit.drained)))) {
        throw new Error(`CLI process did not exit: ${sessionId}`)
      }
    }))
    await Promise.all([...this.teamStopOperations.values()])
  }

  private async readProcessOutputStream(
    sessionId: string,
    stream: ReadableStream | null | undefined,
    streamName: 'stdout' | 'stderr',
  ): Promise<void> {
    if (!stream) return

    const session = this.sessions.get(sessionId)
    const reader = stream.getReader()
    const decoder = new TextDecoder()

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        const text = decoder.decode(value, { stream: true })
        if (!text.trim()) continue

        if (session) {
          for (const line of text
            .split('\n')
            .map((entry) => entry.trim())
            .filter(Boolean)) {
            const lines =
              streamName === 'stderr' ? session.stderrLines : session.stdoutLines
            lines.push(this.redactProcessOutput(line))
            if (lines.length > MAX_CAPTURED_PROCESS_LINES) {
              lines.splice(0, lines.length - MAX_CAPTURED_PROCESS_LINES)
            }
          }
        }

        const logLine = this.redactProcessOutput(text.trim())
        if (streamName === 'stderr') {
          console.error(`[CLI:${sessionId}:stderr] ${logLine}`)
        } else {
          console.log(`[CLI:${sessionId}:stdout] ${logLine}`)
        }
      }
    } catch {
      // Process output read failures should not kill the session.
    }
  }

  private waitForProcessOutputDrain(
    session: SessionProcess,
    timeoutMs = 250,
  ): Promise<boolean> {
    return waitForMigrationExit(session.outputDrain ?? Promise.resolve(), timeoutMs)
  }

  private sendSdkMessage(
    sessionId: string,
    payload: Record<string, unknown>,
  ): boolean {
    const session = this.sessions.get(sessionId)
    if (!session) return false

    const line = JSON.stringify(payload) + '\n'
    if (session.sdkSocket) return session.sdkSocket.send(line) !== 0
    session.pendingOutbound.push(payload.type === 'user' && session.officialOAuth
      ? { line, grantId: session.officialOAuth.grantId }
      : line)
    return true
  }

  private async handleProcessExit(
    sessionId: string,
    proc: SessionProcess['proc'],
    code: number,
  ): Promise<void> {
    console.log(
      `[ConversationService] CLI process for ${sessionId} exited with code ${code}`,
    )

    const activeSession = this.sessions.get(sessionId)
    if (activeSession?.proc === proc) {
      if (activeSession.requestedStop) {
        // Exit may beat the end_session response. Wake its waiter and let the
        // strict stop drain and retire this process without a synthetic error.
        this.cancelPendingControlRequests(activeSession)
        this.clearSessionAutoAnswerWaits(activeSession)
        return
      }
      // A lead process that dies on its own (crash, OOM, provider SDK fault)
      // must not take its approved team with it: members are independent
      // processes, their messages queue in the lead's mailbox, and the next
      // lead start receives the team snapshot again. Explicit stops (close,
      // delete, /clear) still stop workers through stopSession.
      if (activeSession.startupPending) {
        this.cancelPendingControlRequests(
          activeSession,
          new Error('CLI session exited before the control request completed'),
        )
        activeSession.startupExitCode = code
        return
      }
      await this.waitForProcessOutputDrain(activeSession)
      if (this.sessions.get(sessionId) !== activeSession) return
      const exitError = this.buildRuntimeExitMessage(sessionId, code)
      // A caller waiting on the process (a team member's startup) has to say
      // why it is gone, not only that it is.
      this.cancelPendingControlRequests(
        activeSession,
        new Error(`CLI session exited before the control request completed. ${exitError}`),
      )
      void diagnosticsService.recordEvent({
        type: 'cli_runtime_exit',
        severity: cliExitSeverity(code),
        sessionId,
        summary: exitError,
        details: {
          exitCode: code,
          workDir: activeSession.workDir,
          permissionMode: activeSession.permissionMode,
          capturedOutput: this.buildCapturedProcessOutputDetail(activeSession),
          sdkMessages: this.summarizeSdkMessages(activeSession.sdkMessages),
        },
      })
      const callbacks = [...activeSession.outputCallbacks]
      this.clearSessionAutoAnswerWaits(activeSession)
      this.detachSession(sessionId, activeSession)
      this.notifyOutputCallbacks(sessionId, callbacks, {
        type: 'result',
        subtype: 'error',
        is_error: true,
        result: exitError,
        usage: { input_tokens: 0, output_tokens: 0 },
        session_id: sessionId,
      })
    }
  }

  private getPermissionArgs(
    mode: string | undefined,
    dangerousMode: boolean,
  ): string[] {
    if (dangerousMode) {
      return ['--dangerously-skip-permissions']
    }

    const resolvedMode = mode || 'default'
    if (resolvedMode === 'bypassPermissions') {
      return ['--dangerously-skip-permissions']
    }

    const args = [
      '--allow-dangerously-skip-permissions',
      '--permission-mode',
      resolvedMode,
    ]
    return args
  }

  private getRuntimeArgs(options: SessionStartOptions | undefined): string[] {
    const args: string[] = []

    if (options?.model) {
      args.push('--model', options.model)
    }

    if (options?.providerId === null && typeof options.claudeFastMode === 'boolean') {
      const fastMode = options.claudeFastMode && supportsClaudeFast(options.model ?? '')
      args.push('--settings', JSON.stringify({ fastMode, fastModePerSessionOptIn: false }))
    }

    const effort = options?.ultracode && options.providerId === null ? 'ultracode' : options?.effort
    if (effort && !isOpenAIOfficialProviderId(options?.providerId)) {
      args.push('--effort', effort)
    }

    if (options?.thinking && !isOpenAIOfficialProviderId(options.providerId)) {
      args.push('--thinking', options.thinking)
    }

    return args
  }

  private async buildChildEnv(
    workDir: string,
    sdkUrl?: string,
    options?: SessionStartOptions,
    networkSettingsOverride?: NetworkSettings,
    networkRuntimeMetadata?: {
      firstTokenTimeoutDerived: boolean
      streamMaxDurationDerived: boolean
      toolInputDurationDerived: boolean
    },
    providerCapture?: { fingerprint?: string; binding?: ProviderProcessBinding },
  ): Promise<Record<string, string>> {
    // Provider isolation: when Desktop has its own provider config/index,
    // strip inherited provider env vars so the child CLI reads fresh values
    // from ~/.claude/AgentMates/settings.json instead of stale process.env.
    //
    // If the user never configured a Desktop provider and only launched the
    // app/server with ANTHROPIC_* env vars, keep those env vars so Windows
    // dev-mode and env-only setups can still authenticate successfully.
    const PROVIDER_ENV_KEYS = [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_AUTH_TOKEN',
      'ENABLE_TOOL_SEARCH',
      'ANTHROPIC_MODEL',
      'ANTHROPIC_DEFAULT_FABLE_MODEL',
      'ANTHROPIC_DEFAULT_FABLE_MODEL_DESCRIPTION',
      'ANTHROPIC_DEFAULT_FABLE_MODEL_NAME',
      'ANTHROPIC_DEFAULT_FABLE_MODEL_SUPPORTED_CAPABILITIES',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES',
      'ANTHROPIC_DEFAULT_SONNET_MODEL',
      'ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES',
      'ANTHROPIC_DEFAULT_OPUS_MODEL',
      'ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES',
      ...envNamesWithLegacy('SEND_DISABLED_THINKING'),
      'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS',
      'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
      'CLAUDE_CODE_ATTRIBUTION_HEADER',
      'CLAUDE_CODE_MODEL_CONTEXT_WINDOWS',
      PROVIDER_CLIENT_IDENTITY_ENV_KEY,
      OPENAI_OAUTH_PROVIDER_ENV_KEY,
      OPENAI_CODEX_OAUTH_FILE_ENV_KEY,
      OPENAI_CODEX_REASONING_EFFORT_ENV_KEY,
      ...envNamesWithLegacy('OPENAI_FAST_MODE'),
      GROK_OAUTH_PROVIDER_ENV_KEY,
      GROK_OAUTH_FILE_ENV_KEY,
      GROK_MODEL_CATALOG_ENV_KEY,
      DEEPSEEK_OAUTH_PROVIDER_ENV_KEY,
      DEEPSEEK_OAUTH_FILE_ENV_KEY,
      IMAGE_GENERATION_PROVIDER_KIND_ENV_KEY,
      IMAGE_GENERATION_PROVIDER_ID_ENV_KEY,
      IMAGE_GENERATION_BASE_URL_ENV_KEY,
      IMAGE_GENERATION_API_KEY_ENV_KEY,
      IMAGE_GENERATION_MODEL_ENV_KEY,
    ] as const

    const cleanEnv = await getProcessEnvWithTerminalShellEnvironment()
    if (networkRuntimeMetadata) {
      networkRuntimeMetadata.firstTokenTimeoutDerived =
        !cleanEnv.CLAUDE_STREAM_FIRST_TOKEN_TIMEOUT_MS
      networkRuntimeMetadata.streamMaxDurationDerived =
        !cleanEnv.CLAUDE_STREAM_MAX_DURATION_MS
      networkRuntimeMetadata.toolInputDurationDerived =
        !cleanEnv.CLAUDE_STREAM_TOOL_INPUT_MAX_DURATION_MS
    }
    deleteEnvWithLegacy(cleanEnv, 'SESSION_COLLABORATION_TOKEN')
    deleteEnvWithLegacy(cleanEnv, 'SESSION_ID')
    delete cleanEnv.CLAUDE_CODE_OAUTH_TOKEN
    delete cleanEnv.CLAUDE_CODE_ACCOUNT_UUID
    delete cleanEnv.ECHOFLOW_CLAUDE_OAUTH_GRANT_ID
    if (cleanEnv.CLAUDE_CODE_ENTRYPOINT === 'claude-desktop') delete cleanEnv.CLAUDE_CODE_ENTRYPOINT
    deleteEnvWithLegacy(cleanEnv, 'OPENAI_FAST_MODE')
    if (options?.resumeInterruptedTurn === false) {
      delete cleanEnv.CLAUDE_CODE_RESUME_INTERRUPTED_TURN
    }
    deleteEnvWithLegacy(cleanEnv, 'TRACE_PROVIDER_ID')
    deleteEnvWithLegacy(cleanEnv, 'TRACE_PROVIDER_NAME')
    deleteEnvWithLegacy(cleanEnv, 'TRACE_PROVIDER_FORMAT')
    if (this.shouldStripInheritedProviderEnv(options?.providerId)) {
      for (const key of PROVIDER_ENV_KEYS) {
        delete cleanEnv[key]
      }
    }

    let desktopServerUrl: string | undefined
    if (sdkUrl) {
      try {
        const parsed = new URL(sdkUrl)
        desktopServerUrl = `http://${parsed.host}`
      } catch {
        desktopServerUrl = undefined
      }
    }

    // A Magpie session runs any model in Magpie's catalog; write the catalog's
    // current windows and reply limits back first so the env built below carries them.
    await this.providerService.refreshMagpieProvider(
      typeof options?.providerId === 'string' ? options.providerId : null,
    )
    const resolved = typeof options?.providerId === 'string'
      ? await this.providerService.resolveProcessProvider(options.providerId, providerCapture)
      : null
    const explicitProvider = resolved?.provider
    if (explicitProvider && providerCapture) {
      providerCapture.fingerprint = JSON.stringify(explicitProvider)
    }
    const explicitProviderEnv = resolved?.env
    if (explicitProviderEnv) {
      deleteEnvWithLegacy(explicitProviderEnv, 'OPENAI_FAST_MODE')
      // The CLI chooses its cloud SDK before using ANTHROPIC_BASE_URL. Only the
      // selected provider may supply those switches in the final env merge.
      for (const key of Object.keys(cleanEnv)) {
        if (key.toUpperCase().startsWith('CLAUDE_CODE_USE_') && isProviderManagedEnvVar(key)) {
          delete cleanEnv[key]
        }
      }
    }
    const networkEnv = buildNetworkEnvironment(
      resolveProviderNetworkSettings(
        networkSettingsOverride ?? await loadNetworkSettings(),
        explicitProvider?.proxy,
      ),
      cleanEnv,
    )
    // The overall-duration cap has to scale with the user's "请求超时" or raising
    // that setting can never extend a long response — the cap is a wall-clock
    // budget that no chunk resets, so a slow local model that legitimately
    // thinks past it is killed mid-stream (#1307). The floor keeps the existing
    // 600s protection from being TIGHTENED when the user configures a short
    // first-byte budget (a lower cap would kill legitimate long responses even
    // earlier); the per-turn hot update below mirrors this for live turns.
    const streamMaxDurationMs = resolveStreamMaxDurationMs(networkEnv.API_TIMEOUT_MS)
    const traceCaptureEnabled = (await readTraceCaptureSettings()).enabled
    const agentTeamsEnabled = await new SettingsService().getAgentTeamsEnabled()
    if (explicitProviderEnv && options?.model?.trim()) {
      explicitProviderEnv.ANTHROPIC_MODEL = options.model.trim()
    }
    const attributionHeaderEnv = attributionHeaderEnvForModel(
      options?.model?.trim() ||
        explicitProviderEnv?.ANTHROPIC_MODEL ||
        cleanEnv.ANTHROPIC_MODEL,
    )

    let cliDiagnosticsPath: string | undefined
    try {
      await diagnosticsService.prepareCliDiagnosticsStorage()
      cliDiagnosticsPath = diagnosticsService.getCliDiagnosticsPath()
    } catch {
      // Diagnostics must never block session startup or point the child at an
      // unsafe path when private storage could not be prepared.
    }

    const officialOAuthEnv = this.shouldMarkManagedOAuth(options?.providerId)
      ? await hahaOAuthService.prepareDesktopOAuthEnv(cleanEnv)
      : undefined
    return {
      ...cleanEnv,
      CLAUDE_CODE_ENABLE_TASKS: '1',
      // Resolve the same preference shown in General before launching the CLI.
      ECHOFLOW_AGENT_TEAMS_ENABLED: agentTeamsEnabled ? '1' : '0',
      ECHOFLOW_TEAM_REVIEW_REQUIRED: sdkUrl ? '1' : readEnvWithLegacy(cleanEnv, 'TEAM_REVIEW_REQUIRED') || '0',
      ECHOFLOW_TEAM_LEADER_RUNTIME: JSON.stringify({ providerId: options?.providerId ?? 'claude-official', modelId: options?.model || explicitProviderEnv?.ANTHROPIC_MODEL || cleanEnv.ANTHROPIC_MODEL || 'default', ...(options?.effort ? { effortLevel: options.effort } : {}) }),
      CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: '1',
      // Desktop must fail stuck provider streams instead of leaving the UI running forever.
      CLAUDE_ENABLE_STREAM_WATCHDOG: cleanEnv.CLAUDE_ENABLE_STREAM_WATCHDOG || '1',
      // Third-party providers can stay silent for minutes mid-stream (thinking
      // phases emit no SSE bytes, and many gateways never send pings), so the
      // CLI's 90s idle default kills healthy streams (#766). 240s still frees
      // a truly dead connection without shooting slow ones.
      CLAUDE_STREAM_IDLE_TIMEOUT_MS: cleanEnv.CLAUDE_STREAM_IDLE_TIMEOUT_MS || '240000',
      // Overall wall-clock cap for one streaming response, NOT reset by chunks.
      // The 240s idle timer above is reset by every SSE event, so an upstream
      // that trickles content deltas (e.g. a huge tool_use input_json_delta)
      // just under 240s apart keeps it alive forever and the request hangs with
      // no completion (#766: "卡住" with slowly growing tokens). This independent
      // cap frees such a stream after a fixed duration regardless of trickle.
      // It tracks the user's "请求超时" (never below MIN_STREAM_MAX_DURATION_MS)
      // so that raising the timeout also extends legitimately long responses,
      // and a provider preset's own CLAUDE_STREAM_MAX_DURATION_MS still wins
      // via the explicitProviderEnv spread below (#1307).
      CLAUDE_STREAM_MAX_DURATION_MS:
        cleanEnv.CLAUDE_STREAM_MAX_DURATION_MS || String(streamMaxDurationMs),
      // Abort a local tool call when its JSON arguments stop making progress.
      // Healthy input_json_delta events reset this budget; the independent full
      // response cap above still bounds a stream that trickles forever. The
      // upstream emits tool JSON one complete key/value at a time, so writing a
      // long `content` string is silent until that value is finished: the
      // budget follows the user's "请求超时" instead of a fixed 120s (#1536).
      CLAUDE_STREAM_TOOL_INPUT_MAX_DURATION_MS:
        cleanEnv.CLAUDE_STREAM_TOOL_INPUT_MAX_DURATION_MS ||
        String(resolveStreamToolInputDurationMs(networkEnv.API_TIMEOUT_MS)),
      // Time-to-first-token budget: how long to wait for the FIRST streamed
      // chunk after response headers arrive. The idle timer above is the wrong
      // knob for slow prefill — it kills healthy local/3P models that take
      // minutes to emit their first token (#826). Tie this to the user's
      // request-timeout setting (API_TIMEOUT_MS, from networkEnv) so raising
      // "请求超时" actually extends how long we wait for the first token. The
      // CLI switches to the shorter idle budget once tokens start flowing.
      CLAUDE_STREAM_FIRST_TOKEN_TIMEOUT_MS:
        cleanEnv.CLAUDE_STREAM_FIRST_TOKEN_TIMEOUT_MS || networkEnv.API_TIMEOUT_MS,
      // When a stream does get aborted, retry as streaming instead of falling
      // back to non-streaming: a non-streaming request must wait for the FULL
      // generation before the first response byte, so slow providers can never
      // finish inside API_TIMEOUT_MS — the fallback loops 5-minute aborts
      // forever while the UI shows "running" (#766). It can also double-run
      // tools (upstream inc-4258).
      CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: cleanEnv.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK || '1',
      ...(cliDiagnosticsPath ? { CLAUDE_CODE_DIAGNOSTICS_FILE: cliDiagnosticsPath } : {}),
      CLAUDE_COWORK_MEMORY_PATH_OVERRIDE: this.resolveDesktopAutoMemoryPath(workDir),
      CALLER_DIR: workDir,
      PWD: workDir,
      ...(sdkUrl
        ? {
            // Runtime config changes restart the SDK child as soon as its result
            // arrives. Flush the completed turn first so the replacement can
            // reliably choose --resume and load the context (#1033).
            CLAUDE_CODE_EAGER_FLUSH: cleanEnv.CLAUDE_CODE_EAGER_FLUSH || '1',
            // The CLI may keep processing internally after an SDK `result`
            // (for example, a completed background Agent can enqueue one last
            // model follow-up). Desktop cleanup must use the CLI's authoritative
            // running/idle boundary or a disconnected renderer can kill that
            // follow-up after the fixed idle grace period.
            CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
            ECHOFLOW_COMPUTER_USE_HOST_BUNDLE_ID: PRODUCT_IDENTITY.appId,
          }
        : {}),
      ...(sdkUrl && traceCaptureEnabled
        ? { ECHOFLOW_TRACE_API_CALLS: '1' }
        : {}),
      ...(sdkUrl && traceCaptureEnabled && explicitProvider
        ? {
            ECHOFLOW_TRACE_PROVIDER_ID: explicitProvider.id,
            ECHOFLOW_TRACE_PROVIDER_NAME: explicitProvider.name,
            ECHOFLOW_TRACE_PROVIDER_FORMAT: explicitProvider.apiFormat ?? 'anthropic',
          }
        : {}),
      ...(desktopServerUrl
        ? {
            ECHOFLOW_DESKTOP_SERVER_URL: desktopServerUrl,
            ECHOFLOW_SESSION_COLLABORATION_TOKEN: new URL(sdkUrl!).searchParams.get('token') ?? '',
            ECHOFLOW_SESSION_ID: new URL(sdkUrl!).pathname.split('/').pop() ?? '',
          }
        : {}),
      ...(sdkUrl
        ? {
            ECHOFLOW_DESKTOP_AWAIT_MCP: '1',
            ECHOFLOW_DESKTOP_AWAIT_MCP_TIMEOUT_MS: '5000',
          }
        : {}),
      // Tell the CLI entrypoint to skip project .env loading. Provider env
      // should come from Desktop-managed config or inherited launch env, not
      // be reintroduced from the repo's .env file.
      ECHOFLOW_SKIP_DOTENV: '1',
      // Keep the SDK runtime identity for auth and client behavior, but stamp
      // desktop-owned transcripts with an entrypoint visible to Claude /resume.
      ECHOFLOW_TRANSCRIPT_ENTRYPOINT: 'claude-desktop',
      ...(explicitProviderEnv
        ? { CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1' }
        : {}),
      // "官方" 模式 (AgentMates/settings.json 没 provider env) 下,把 CLI 标记为
      // managed-OAuth,让它忽略外部 ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN
      // 残留、只走用户 /login 的 OAuth token。自定义 provider 模式绝不能设,
      // 否则 CLI 会忽略 provider 的 AUTH_TOKEN、错误地走 OAuth 打到第三方
      // endpoint。详见 src/utils/auth.ts isManagedOAuthContext()。
      ...(explicitProviderEnv ?? {}),
      ...(
        isOpenAIOfficialProviderId(options?.providerId) &&
        isOpenAIReasoningEffort(options?.effort)
          ? { [OPENAI_CODEX_REASONING_EFFORT_ENV_KEY]: options.effort }
          : {}
      ),
      ...(isOpenAIOfficialProviderId(options?.providerId) && options?.openAIFastMode === true
        ? { ECHOFLOW_OPENAI_FAST_MODE: '1' } : {}),
      ...networkEnv,
      ...officialOAuthEnv,
      ...attributionHeaderEnv,
    }
  }

  private resolveDesktopAutoMemoryPath(workDir: string): string {
    const memoryProjectRoot = fs.existsSync(workDir)
      ? findCanonicalGitRoot(workDir) ?? workDir
      : workDir
    return (
      path.join(
        getEchoFlowConfigDir(),
        'projects',
        sanitizePath(memoryProjectRoot),
        AUTO_MEMORY_DIRNAME,
      ) + path.sep
    ).normalize('NFC')
  }

  private syncOfficialOAuth(
    sessionId: string,
    session: SessionProcess,
  ): 'ready' | 'unavailable' | 'unsynced' {
    const login = session.officialOAuth
    if (!login) return 'ready'
    const token = hahaOAuthService.currentDesktopAccessToken(login.grantId)
    if (!token) return 'unavailable'
    const socket = session.sdkSocket
    // Disconnected user input is checked again on attach. Never buffer a bearer.
    if (!socket || login.accessToken === token) return 'ready'
    try {
      const sent = this.sendSdkMessage(sessionId, {
        type: 'update_environment_variables',
        variables: {
          CLAUDE_CODE_OAUTH_TOKEN: token,
          CLAUDE_CODE_ACCOUNT_UUID: login.accountUuid ?? '',
          ECHOFLOW_CLAUDE_OAUTH_GRANT_ID: login.grantId,
        },
      })
      if (!sent || this.sessions.get(sessionId) !== session || session.sdkSocket !== socket) return 'unsynced'
      login.accessToken = token
      // The credential update and the input are separate writes. Only the
      // former has been accepted if the login changed while writing it.
      const current = hahaOAuthService.currentDesktopAccessToken(login.grantId)
      if (!current) return 'unavailable'
      return current === token ? 'ready' : 'unsynced'
    } catch {
      return 'unsynced'
    }
  }

  private async refreshOfficialOAuthToken(
    sessionId: string,
    session: SessionProcess,
    unauthorized = false,
  ): Promise<boolean> {
    // A CLI launched with settings-based auth keeps that route for its lifetime.
    const login = session.officialOAuth
    if (!login) return true
    const socket = session.sdkSocket
    try {
      const token = unauthorized
        ? (await hahaOAuthService.recoverFromUnauthorized(login.accessToken, login.grantId))?.accessToken
        : await hahaOAuthService.ensureFreshAccessToken(login.grantId)
      if (!token || this.sessions.get(sessionId) !== session || session.sdkSocket !== socket) return false
      // Ordinary sends publish at their final write boundary. A rejected SDK
      // request is already waiting for the replacement on this exact socket.
      return !unauthorized || (socket !== null && this.syncOfficialOAuth(sessionId, session) === 'ready')
    } catch (err) {
      console.error(
        '[conversationService] refresh official OAuth token failed:',
        err instanceof Error ? err.message : err,
      )
      return false
    }
  }

  private recoverOfficialOAuthAfter401(
    sessionId: string,
    session: SessionProcess,
  ): void {
    const login = session.officialOAuth
    if (!login || login.recovery) return

    const recovery = this.refreshOfficialOAuthToken(sessionId, session, true)
    login.recovery = migrationMaintenance.track(recovery)
    void recovery.finally(() => {
      if (login.recovery === recovery) delete login.recovery
    })
  }

  private shouldStripInheritedProviderEnv(providerId?: string | null): boolean {
    if (providerId !== undefined) {
      return true
    }

    const configDir = getEchoFlowConfigDir()
    const internalDir = getEchoFlowInternalDir(configDir)
    const providersIndexPath = path.join(internalDir, 'providers.json')
    const settingsPath = path.join(internalDir, 'settings.json')

    if (fs.existsSync(providersIndexPath)) {
      return true
    }

    try {
      const raw = fs.readFileSync(settingsPath, 'utf-8')
      const parsed = JSON.parse(raw) as { env?: Record<string, string> }
      const env = parsed.env ?? {}
      return [
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_BASE_URL',
        'ANTHROPIC_AUTH_TOKEN',
        'ENABLE_TOOL_SEARCH',
        'ANTHROPIC_MODEL',
        'ANTHROPIC_DEFAULT_FABLE_MODEL',
        'ANTHROPIC_DEFAULT_FABLE_MODEL_DESCRIPTION',
        'ANTHROPIC_DEFAULT_FABLE_MODEL_NAME',
        'ANTHROPIC_DEFAULT_FABLE_MODEL_SUPPORTED_CAPABILITIES',
        'ANTHROPIC_DEFAULT_HAIKU_MODEL',
        'ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES',
        'ANTHROPIC_DEFAULT_SONNET_MODEL',
        'ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES',
        'ANTHROPIC_DEFAULT_OPUS_MODEL',
        'ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES',
        ...envNamesWithLegacy('SEND_DISABLED_THINKING'),
        'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
        'CLAUDE_CODE_ATTRIBUTION_HEADER',
        'CLAUDE_CODE_MODEL_CONTEXT_WINDOWS',
        OPENAI_OAUTH_PROVIDER_ENV_KEY,
        OPENAI_CODEX_OAUTH_FILE_ENV_KEY,
        GROK_OAUTH_PROVIDER_ENV_KEY,
        GROK_OAUTH_FILE_ENV_KEY,
        GROK_MODEL_CATALOG_ENV_KEY,
        DEEPSEEK_OAUTH_PROVIDER_ENV_KEY,
        DEEPSEEK_OAUTH_FILE_ENV_KEY,
        IMAGE_GENERATION_PROVIDER_KIND_ENV_KEY,
        IMAGE_GENERATION_PROVIDER_ID_ENV_KEY,
        IMAGE_GENERATION_BASE_URL_ENV_KEY,
        IMAGE_GENERATION_API_KEY_ENV_KEY,
        IMAGE_GENERATION_MODEL_ENV_KEY,
      ].some((key) => typeof env[key] === 'string' && env[key]!.trim().length > 0)
    } catch {
      return false
    }
  }

  /**
   * 只有当用户处于"官方"模式(没有激活任何自定义 provider)时,才把 CLI 标记为
   * managed-OAuth。激活自定义 provider 时 settings.json 里有 ANTHROPIC_AUTH_TOKEN;
   * 这种情况下 CLI 必须按 token 路径走第三方 endpoint,不能被 managed 规则
   * 强制切 OAuth。
   *
   * 默认 (读不到 settings.json) 按"官方"处理 — 即使用户从未用过 AgentMates
   * provider 管理,也希望官方 OAuth 能正常工作。
   */
  private shouldMarkManagedOAuth(providerId?: string | null): boolean {
    if (providerId === null) {
      return true
    }
    if (typeof providerId === 'string') {
      return false
    }

    const configDir = getEchoFlowConfigDir()
    const settingsPath = path.join(getEchoFlowInternalDir(configDir), 'settings.json')
    try {
      const raw = fs.readFileSync(settingsPath, 'utf-8')
      const parsed = JSON.parse(raw) as { env?: Record<string, string> }
      const env = parsed.env ?? {}
      if (env[OPENAI_OAUTH_PROVIDER_ENV_KEY] === '1') {
        return false
      }
      if (env[GROK_OAUTH_PROVIDER_ENV_KEY] === '1') {
        return false
      }
      if (env[DEEPSEEK_OAUTH_PROVIDER_ENV_KEY] === '1') {
        return false
      }
      const hasProviderEnv = [
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_AUTH_TOKEN',
        'ANTHROPIC_BASE_URL',
      ].some(
        (key) =>
          typeof env[key] === 'string' && env[key]!.trim().length > 0,
      )
      return !hasProviderEnv
    } catch {
      return true
    }
  }

  private resolveCliArgs(baseArgs: string[], cliRuntimeId?: ClaudeCodeRuntimeId): string[] {
    const installedPath = resolveClaudeCodeRuntimePath(cliRuntimeId)
    const launcher = resolveClaudeCliLauncher({
      cliPath: cliRuntimeId === undefined ? process.env.CLAUDE_CLI_PATH : installedPath,
      execPath: process.execPath,
    })

    if (!launcher) {
      if (process.platform === 'win32') {
        return [
          process.execPath,
          '--preload',
          path.resolve(import.meta.dir, '../../../preload.ts'),
          path.resolve(import.meta.dir, '../../entrypoints/cli.tsx'),
          ...baseArgs,
        ]
      }
      return [path.resolve(import.meta.dir, '../../../bin/agentmates'), ...baseArgs]
    }

    return buildClaudeCliArgs(launcher, baseArgs, process.env.CLAUDE_APP_ROOT)
  }

  private clearStaleLock(sessionId: string): boolean {
    const lockDir = path.join(getEchoFlowConfigDir(), '.lock')
    const lockFile = path.join(lockDir, sessionId)
    if (!fs.existsSync(lockFile)) {
      return false
    }

    try {
      fs.unlinkSync(lockFile)
      return true
    } catch {
      return false
    }
  }

  private buildStartupError(
    sessionId: string,
    exitCode: number,
  ): ConversationStartupError {
    const session = this.sessions.get(sessionId)
    const capturedOutput = this.buildCapturedProcessOutputDetail(session)
    const recentMessages = session?.sdkMessages ?? []
    const resultMessage = [...recentMessages]
      .reverse()
      .find((msg) => msg?.type === 'result' && msg.is_error)
    const assistantApiError = [...recentMessages]
      .reverse()
      .find((msg) => this.isAssistantApiErrorMessage(msg))
    const authStatus = [...recentMessages]
      .reverse()
      .find((msg) => msg?.type === 'auth_status')
    const detail =
      this.extractStartupDetail(resultMessage) ||
      this.extractAssistantApiErrorDetail(assistantApiError) ||
      this.extractStartupDetail(authStatus) ||
      capturedOutput

    if (
      /(not logged in|run \/login|sign in again|login required|unauthenticated|logged_out)/i.test(
        detail,
      )
    ) {
      return new ConversationStartupError(
        `Desktop chat could not start because the ${PRODUCT_NAME} CLI is not authenticated. Run \`./bin/agentmates /login\` or provide valid API credentials, then retry.`,
        'CLI_AUTH_REQUIRED',
      )
    }

    if (/session id .*already in use/i.test(detail)) {
      return new ConversationStartupError(
        `Session ${sessionId} is already in use by another CLI process or transcript.`,
        'CLI_SESSION_CONFLICT',
        true,
      )
    }

    const normalizedDetail = detail.trim()
    // A Bun crash report identifies a runtime failure, not its cause. Preserve
    // the panic and report URL without inferring memory exhaustion from the
    // platform, exit code, or process memory snapshot.
    if (/Bun has crashed/i.test(normalizedDetail) && /\bWindows\b/.test(normalizedDetail)) {
      return new ConversationStartupError(
        `CLI runtime crashed during startup (code ${exitCode}). Include the crash output and diagnostics when reporting this problem. Crash output: ${normalizedDetail}`,
        'CLI_START_FAILED',
        true,
      )
    }
    return new ConversationStartupError(
      normalizedDetail
        ? `CLI exited during startup (code ${exitCode}): ${normalizedDetail}`
        : `CLI exited during startup with code ${exitCode}; no CLI stderr/stdout or SDK error payload was captured before exit.`,
      'CLI_START_FAILED',
      true,
    )
  }

  private buildRuntimeExitMessage(sessionId: string, exitCode: number): string {
    const session = this.sessions.get(sessionId)
    const capturedOutput = this.buildCapturedProcessOutputDetail(session)
    const recentMessages = session?.sdkMessages ?? []
    const resultMessage = [...recentMessages]
      .reverse()
      .find((msg) => msg?.type === 'result' && msg.is_error)
    const assistantApiError = [...recentMessages]
      .reverse()
      .find((msg) => this.isAssistantApiErrorMessage(msg))
    const authStatus = [...recentMessages]
      .reverse()
      .find((msg) => msg?.type === 'auth_status')
    const detail =
      this.extractStartupDetail(resultMessage) ||
      this.extractAssistantApiErrorDetail(assistantApiError) ||
      this.extractStartupDetail(authStatus) ||
      capturedOutput

    return detail
      ? `CLI process exited unexpectedly (code ${exitCode}): ${detail}`
      : `CLI process exited unexpectedly with code ${exitCode}; no CLI stderr/stdout or SDK error payload was captured before exit.`
  }

  private buildCapturedProcessOutputDetail(
    session: SessionProcess | undefined,
  ): string {
    if (!session) return ''

    const stderrText = (session.stderrLines ?? []).join('\n').trim()
    const stdoutText = (session.stdoutLines ?? []).join('\n').trim()

    if (stderrText && stdoutText) {
      return `stderr:\n${stderrText}\nstdout:\n${stdoutText}`
    }

    return stderrText || stdoutText
  }

  private redactProcessOutput(line: string): string {
    return line
      .replace(/(ANTHROPIC_(?:API_KEY|AUTH_TOKEN)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]')
      .replace(/((?:api[_-]?key|auth[_-]?token|access[_-]?token)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]')
      .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+/gi, '$1[REDACTED]')
  }

  private extractStartupDetail(message: any): string {
    if (!message) return ''

    if (typeof message.result === 'string') return message.result
    if (typeof message.status === 'string') return message.status
    if (typeof message.message === 'string') return message.message

    if (Array.isArray(message?.errors)) {
      return message.errors
        .filter((value: unknown): value is string => typeof value === 'string')
        .join('\n')
    }

    return ''
  }

  private isAssistantApiErrorMessage(message: any): boolean {
    return (
      message?.type === 'assistant' &&
      (message.isApiErrorMessage === true || typeof message.error === 'string')
    )
  }

  private extractAssistantApiErrorDetail(message: any): string {
    if (!this.isAssistantApiErrorMessage(message)) return ''

    const text = this.extractAssistantText(message)
    const error = typeof message.error === 'string' ? message.error : ''
    if (text && error) return `${error}: ${text}`
    return text || error
  }

  private extractAssistantText(message: any): string {
    const content = message?.message?.content
    if (!Array.isArray(content)) return ''
    const textBlock = content.find(
      (block: unknown): block is { type: string; text: string } =>
        !!block &&
        typeof block === 'object' &&
        (block as { type?: unknown }).type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string',
    )
    return textBlock?.text || ''
  }

  private extractSdkErrorEvent(message: any): {
    type: string
    summary: string
    details: Record<string, unknown>
  } | null {
    if (message?.type === 'system' && message.subtype === 'api_retry') {
      const detail = typeof message.error_message === 'string' ? message.error_message : ''
      return {
        type: 'sdk_api_retry',
        summary: sanitizeRetryDiagnosticText(detail || `API request retry: ${message.error ?? 'unknown'}`),
        details: {
          attempt: message.attempt,
          maxRetries: message.max_retries,
          retryDelayMs: message.retry_delay_ms,
          errorStatus: message.error_status,
          error: message.error,
          requestId: typeof message.request_id === 'string' ? sanitizeRetryDiagnosticText(message.request_id) : undefined,
          messageUuid: message.uuid,
        },
      }
    }

    if (this.isAssistantApiErrorMessage(message)) {
      const summary = this.redactProcessOutput(
        this.extractAssistantApiErrorDetail(message) || 'Assistant API error',
      )
      return {
        type: 'sdk_api_error',
        summary,
        details: {
          sdkType: message.type,
          error: typeof message.error === 'string' ? message.error : undefined,
          isApiErrorMessage: message.isApiErrorMessage === true,
          messageText: this.extractAssistantText(message)
            ? this.redactProcessOutput(this.extractAssistantText(message))
            : undefined,
          errorDetails:
            typeof message.errorDetails === 'string'
              ? this.redactProcessOutput(message.errorDetails)
              : undefined,
        },
      }
    }

    if (message?.type === 'result' && message.is_error) {
      const summary = this.redactProcessOutput(
        this.extractStartupDetail(message) || 'SDK result error',
      )
      return {
        type: 'sdk_result_error',
        summary,
        details: {
          sdkType: message.type,
          subtype: message.subtype,
          isError: true,
          result:
            typeof message.result === 'string'
              ? this.redactProcessOutput(message.result)
              : undefined,
          status:
            typeof message.status === 'string'
              ? this.redactProcessOutput(message.status)
              : undefined,
          usage: message.usage,
        },
      }
    }

    return null
  }

  private summarizeSdkMessages(messages: any[]): unknown[] {
    return messages.slice(-MAX_CAPTURED_SDK_SUMMARY).map((message) => {
      if (!message || typeof message !== 'object') {
        return { type: 'unknown' }
      }
      return {
        type: typeof message.type === 'string' ? message.type : 'unknown',
        ...(typeof message.subtype === 'string' ? { subtype: message.subtype } : {}),
        ...(typeof message.is_error === 'boolean' ? { is_error: message.is_error } : {}),
        ...(this.isSafeSdkStatus(message.status) ? { status: message.status } : {}),
        ...(this.sdkErrorCategory(message) ? { errorCategory: this.sdkErrorCategory(message) } : {}),
      }
    })
  }

  private isSafeSdkStatus(value: unknown): value is string {
    return typeof value === 'string' && /^(?:failed|error|success|completed|cancelled|canceled|pending|running)$/i.test(value)
  }

  private sdkErrorCategory(message: any): string | undefined {
    if (message?.type === 'assistant' && (message.isApiErrorMessage === true || message.error !== undefined)) {
      return 'api_error'
    }
    if (message?.type === 'result' && message.is_error === true) return 'result_error'
    if (message?.type === 'auth_status') return 'authentication'
    return undefined
  }

  private async buildUserContent(
    content: string,
    sessionId: string,
    attachments?: AttachmentRef[],
    selection?: PromptCommandSelection,
  ): Promise<UserContentBlock[]> {
    const materialized = await this.materializeAttachments(sessionId, attachments)
    if (!selection) return this.attachmentContent(content, materialized)
    // The CLI treats a fragment as a line range and scans for @mentions even
    // within a quoted path. Only move losslessly representable references.
    if (materialized.paths.some(file => /["#\r\n]|\s@/.test(file) || file.endsWith(' (agent)'))) {
      return this.attachmentContent(content, materialized)
    }
    return this.attachmentContent(content, materialized, await attachedPromptCommand(content, selection))
  }

  async prepareRuntimeAttachments(sessionId: string, attachments: AttachmentRef[], supportsImages: boolean) {
    if (!Array.isArray(attachments) || attachments.some(item =>
      !item || (item.type !== 'image' && item.type !== 'file') ||
      (item.path !== undefined && (typeof item.path !== 'string' || !path.isAbsolute(item.path))) ||
      (item.data !== undefined && typeof item.data !== 'string') ||
      (!item.path && !item.data)
    )) throw ApiError.badRequest('Invalid runtime attachment')
    const images = attachments.filter(isInlineImageAttachment)
    if (images.length && !supportsImages) throw ApiError.conflict('The selected runtime does not support image attachments')
    const prepared = await this.materializeAttachments(sessionId, attachments)
    if (prepared.imageBlocks.length !== images.length || prepared.paths.length + images.length !== attachments.length) {
      throw ApiError.badRequest('Could not prepare every runtime attachment')
    }
    const media = prepared.imageBlocks.map(({ source }): RuntimeAttachment => {
      const mimeType = source.media_type
      if (mimeType !== 'image/png' && mimeType !== 'image/jpeg' && mimeType !== 'image/webp' && mimeType !== 'image/gif') {
        throw ApiError.badRequest('Unsupported image format')
      }
      return { kind: 'image', mimeType, dataBase64: source.data }
    })
    const files = prepared.paths.map((file): RuntimeReference => ({
      kind: 'file', uri: pathToFileURL(file).href, label: path.basename(file),
    }))
    return { media, files, history: (text: string) => this.attachmentContent(text, prepared) }
  }

  private attachmentContent(
    content: string,
    materialized: MaterializedAttachments,
    command?: PromptCommandSelection,
  ): UserContentBlock[] {
    const trimmed = content.trim()
    const files = materialized.paths.map(file => `@"${file}"`).join(' ')
    const blocks: UserContentBlock[] = []
    if (command) {
      if (files) blocks.push({ type: 'text', text: files })
    } else {
      const text = files
        ? `${files} ${trimmed || 'Please analyze the attached files.'}`
        : trimmed || (materialized.imageBlocks.length ? 'Please analyze the attached image.' : '')
      blocks.push({ type: 'text', text })
    }
    blocks.push(...materialized.imageBlocks)
    for (const metadataText of materialized.imageMetadataTexts) {
      blocks.push({ type: 'text', text: metadataText })
    }
    // Only the final SDK block is command input. Files stay out of the
    // arguments and workflow JSON, and the CLI checks the resolved command.
    if (command) {
      const offset = command.contextLength ?? 0
      if (offset) blocks.push({ type: 'text', text: content.slice(0, offset) })
      blocks.push({
        type: 'text', text: trimmed.slice(offset),
        attachedPromptCommand: {
          selection: command,
          precedingBlockCount: blocks.length,
          ...(materialized.commandAttachments.length && { attachments: materialized.commandAttachments }),
        },
      })
    }
    return blocks
  }

  private async materializeAttachments(
    sessionId: string,
    attachments?: AttachmentRef[],
  ): Promise<MaterializedAttachments> {
    const empty = (): MaterializedAttachments => ({
      paths: [],
      commandAttachments: [],
      imageBlocks: [],
      imageMetadataTexts: [],
    })

    if (!attachments || attachments.length === 0) {
      return empty()
    }

    const uploadDir = path.join(
      getEchoFlowConfigDir(),
      'uploads',
      sessionId,
    )

    const commandAttachments: MaterializedAttachments['commandAttachments'] = []
    const imageBlocks: MaterializedAttachments['imageBlocks'] = []
    const imageMetadataTexts: string[] = []
    for (const originalAttachment of attachments) {
      const attachment = originalAttachment.path
        ? { ...originalAttachment, path: resolveRelocatedAttachmentPath(originalAttachment.path) }
        : originalAttachment
      const name = typeof attachment.name === 'string' && attachment.name
      if (isInlineImageAttachment(attachment)) {
        const image = await this.materializeImageAttachment(attachment, uploadDir)
        if (image) {
          imageBlocks.push(image.block)
          if (image.metadataText) imageMetadataTexts.push(image.metadataText)
          commandAttachments.push({
            type: 'image', path: image.sourcePath, mimeType: image.block.source.media_type,
            ...(name && { name }),
          })
          continue
        }
      }

      let filePath = attachment.path
      if (!filePath) {
        if (!attachment.data) continue
        const parsed = this.parseAttachmentData(attachment.data)
        if (!parsed) continue
        const ext = this.getAttachmentExtension({
          ...attachment,
          mimeType: attachment.mimeType ?? parsed.mimeType,
        })
        filePath = this.writeUploadAttachment(uploadDir, uploadName(attachment, ext), parsed.payload)
      }
      commandAttachments.push({
        type: 'file', path: filePath,
        ...(attachment.isDirectory === true && { isDirectory: true }),
        ...(name && { name }),
        ...(typeof attachment.mimeType === 'string' && attachment.mimeType && { mimeType: attachment.mimeType }),
      })
    }

    return {
      paths: commandAttachments.filter(item => item.type === 'file').map(item => item.path),
      commandAttachments,
      imageBlocks,
      imageMetadataTexts,
    }
  }

  private parseAttachmentData(data: string): { payload: Buffer; mimeType?: string } | null {
    const match = data.match(/^data:([^;,]+)?;base64,(.*)$/)
    const encoded = match ? match[2] : data

    try {
      return {
        payload: Buffer.from(encoded ?? '', 'base64'),
        mimeType: match?.[1],
      }
    } catch {
      return null
    }
  }

  private async materializeImageAttachment(
    attachment: AttachmentRef,
    uploadDir: string,
  ): Promise<{ block: MaterializedAttachments['imageBlocks'][number]; sourcePath: string; metadataText?: string } | null> {
    const source = this.readImageAttachmentPayload(attachment)
    if (!source) {
      return null
    }

    try {
      const resized = await maybeResizeAndDownsampleImageBuffer(
        source.payload,
        source.payload.length,
        source.ext,
      )
      const { extension: normalizedExt, name: storedName } = imageUpload(attachment, resized.mediaType)
      // Always stage the normalized bytes. ImageGen only accepts session uploads
      // and prior generated outputs, so an attachment can be edited without
      // granting the tool arbitrary filesystem read/upload access.
      const sourcePath = this.writeUploadAttachment(
        uploadDir,
        storedName,
        resized.buffer,
      )
      const metadataText = resized.dimensions
        ? createImageMetadataText(resized.dimensions, sourcePath)
        : sourcePath
          ? `[Image source: ${sourcePath}]`
          : undefined

      return {
        block: {
          type: 'image',
          source: {
            type: 'base64',
            media_type: `image/${normalizedExt}`,
            data: resized.buffer.toString('base64'),
          },
        },
        sourcePath,
        metadataText: metadataText ?? undefined,
      }
    } catch (error) {
      logError(error)
      console.warn(
        `[ConversationService] Failed to inline image attachment ${attachment.name ?? '<unnamed>'}; falling back to file path`,
      )
      return null
    }
  }

  private readImageAttachmentPayload(
    attachment: AttachmentRef,
  ): { payload: Buffer; ext: string; sourcePath?: string } | null {
    if (attachment.data) {
      const parsed = this.parseAttachmentData(attachment.data)
      if (!parsed) return null
      return {
        payload: parsed.payload,
        ext: this.getAttachmentExtension({
          ...attachment,
          mimeType: attachment.mimeType ?? parsed.mimeType,
        }),
      }
    }

    if (!attachment.path || attachment.isDirectory) {
      return null
    }

    try {
      return {
        payload: fs.readFileSync(attachment.path),
        ext: this.getAttachmentExtension(attachment),
        sourcePath: attachment.path,
      }
    } catch (error) {
      logError(error)
      return null
    }
  }

  private writeUploadAttachment(uploadDir: string, fileName: string, payload: Buffer): string {
    fs.mkdirSync(uploadDir, { recursive: true })
    const outPath = path.join(uploadDir, `${crypto.randomUUID()}-${fileName}`)
    fs.writeFileSync(outPath, payload)
    return outPath
  }

  private getAttachmentExtension(attachment: AttachmentRef): string {
    const byName = attachment.name?.match(/\.([a-z0-9]+)$/i)?.[1]
    if (byName) return byName

    const byPath = attachment.path?.match(/\.([a-z0-9]+)$/i)?.[1]
    if (byPath) return byPath

    const byMime = attachment.mimeType?.split('/')[1]?.split('+')[0]
    if (byMime) return byMime

    return attachment.type === 'image' ? 'png' : 'bin'
  }

  private getSdkTokenFromUrl(sdkUrl: string): string {
    const url = new URL(sdkUrl)
    return url.searchParams.get('token') || ''
  }
}

function controlRequestAbortReason(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason
  return new DOMException('The operation was aborted', 'AbortError')
}

function waitForControlPoll(timeoutMs: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, timeoutMs))
  if (signal.aborted) return Promise.reject(controlRequestAbortReason(signal))

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal.removeEventListener('abort', handleAbort)
      resolve()
    }, timeoutMs)
    const handleAbort = () => {
      clearTimeout(timeout)
      reject(controlRequestAbortReason(signal))
    }
    signal.addEventListener('abort', handleAbort, { once: true })
    if (signal.aborted) handleAbort()
  })
}

function normalizeSessionPermissionUpdates(
  suggestions: unknown[] | undefined,
  toolName: string,
) {
  if (Array.isArray(suggestions) && suggestions.length > 0) {
    return suggestions.map((suggestion) => {
      if (!suggestion || typeof suggestion !== 'object') {
        return suggestion
      }
      return {
        ...suggestion,
        destination: 'session',
      }
    })
  }

  return [
    {
      type: 'addRules',
      rules: [{ toolName }],
      behavior: 'allow',
      destination: 'session',
    },
  ]
}

export const conversationService = new ConversationService()
