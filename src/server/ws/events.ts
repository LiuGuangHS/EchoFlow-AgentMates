import type { PromptCommandMaterials, PromptCommandSelection } from '../../shared/promptCommand.js'
import type { ExpertiseSelection } from '../../shared/expertise.js'
import type { FastModeStatus, RuntimeConfig } from '../../shared/runtimeModes.js'
import type { TeamStopTarget } from '../../shared/stopTarget.js'
import type { ScheduledTaskMetadata } from '../../utils/scheduledTaskMessage.js'
import type { ApprovalRequest, RuntimeEvent, RuntimeEventEnvelope, RuntimeSnapshot } from '../runtime/contract.js'
/**
 * WebSocket event type definitions
 *
 * 定义客户端与服务器之间 WebSocket 通信的消息类型。
 */

// ============================================================================
// Client → Server
// ============================================================================

export type PermissionMode =
  | 'default'
  | 'acceptEdits'
  | 'plan'
  | 'bypassPermissions'
  | 'dontAsk'
  | 'auto'

export type StopTarget = {
  sessionId: string
  /** null explicitly targets a lead with no foreground turn. */
  turnId: string | null
  team?: TeamStopTarget
  /** A rewind confirmation cannot authorize stopping new approvals or background work. */
  forRewind?: boolean
}

/** A bare /clear on a clearReceipts connection may carry clearRequestId.
 * Only its originating connection receives the ID on session_cleared or error.
 * The following message_complete or idle remains a shared terminal frame. */
export type ClientMessage =
  | { type: 'prewarm_session' }
  | { type: 'sync_state' }
  | { type: 'user_message'; content: string; clearRequestId?: string; clientMessageId?: string; runtimeRequestId?: string; selectedCommand?: PromptCommandSelection; expertise?: ExpertiseSelection; nativeMessageUuid?: string; guideId?: string; attachmentRequestId?: string; ultracode?: boolean; attachments?: AttachmentRef[]; sessionReferences?: { sessionId: string }[]; powerActivityLeaseId?: string; replyAnchor?: string | null }
  | { type: 'get_native_delivery'; messageUuid: string }
  | {
      type: 'permission_response'
      requestId: string
      requestInstanceId?: string
      /** One client submission to this approval, independent of the attachment upload. */
      inputAttemptId?: string
      allowed: boolean
      rule?: string
      updatedInput?: Record<string, unknown>
      denyMessage?: string
      permissionUpdates?: unknown[]
      attachments?: AttachmentRef[]
      attachmentAttemptId?: string
      // Optional execution-model switch applied together with an approval
      // (currently honored for ExitPlanMode only): same-provider switches are
      // applied in-process via the SDK set_model control request before the
      // allow response; cross-provider switches approve → interrupt → restart
      // the CLI with the new env → auto-continue execution.
      runtimeOverride?: RuntimeConfig
    }
  | {
      type: 'computer_use_permission_response'
      requestId: string
      inputAttemptId?: string
      response: ComputerUsePermissionResponse
    }
  | { type: 'set_permission_mode'; mode: PermissionMode }
  | ({
      type: 'set_runtime_config'
      /** True pins an account. False with a request ID asks the host to verify a missing legacy selection. */
      preserveProvider?: boolean
      /** Correlates the selection with its acknowledgement or refusal on this connection. */
      runtimeRequestId?: string
      /** Opaque provider-list revision. Checked on admission, never stored or echoed. */
      editRevision?: string
    } & RuntimeConfig)
  | { type: 'set_cli_runtime'; cliRuntimeId: 'bundled' | 'installed' }
  | { type: 'set_antigravity_config'; key: 'model' | 'effort'; value: string; revision: string }
  | { type: 'open_antigravity'; modelId?: string; repository?: { branch?: string; worktree: boolean } }
  | { type: 'open_native_agent'; providerId?: string; modelId?: string; repository?: { branch?: string; worktree: boolean } }
  | { type: 'stop_generation'; target?: StopTarget }
  | { type: 'ask_user_question_activity'; requestId: string; requestInstanceId?: string }
  | { type: 'stop_background_task'; taskId: string }
  | { type: 'ping' }

export type AttachmentRef = {
  type: 'file' | 'image'
  name?: string
  path?: string
  data?: string // base64 for images
  mimeType?: string
  isDirectory?: boolean
}

// ============================================================================
// Server → Client
// ============================================================================

export const RUNTIME_CONFIG_APPLIED_EVENT = 'runtime_config_applied' as const
export const CLI_RUNTIME_APPLIED_EVENT = 'cli_runtime_applied' as const

export type RuntimeTurnMessage = {
  type: 'runtime_turn'
  runtime: RuntimeEventEnvelope & {
    turnId: string
    origin: 'user' | 'engine'
    kind: RuntimeEvent['kind']
    text?: string
    commands?: RuntimeSnapshot['commands']
    plan?: RuntimeSnapshot['plan']
    planId?: string
    removed?: boolean
    title?: string
    state?: string
    reason?: string
    toolCallId?: string
    toolUseId?: string
    toolName?: string
    resultSummary?: string
    isError?: boolean
    incomplete?: boolean
    contextUsed?: number
    contextSize?: number
    cost?: { amount: number; currency: string }
    sessionUsage?: { inputTokens: number; outputTokens: number }
    requestId?: string
    optionId?: string | null
    approval?: Pick<ApprovalRequest, 'title' | 'kind' | 'options'>
  }
}

type ContentStreamMessage =
  | { type: 'content_start'; blockType: 'text' | 'tool_use'; messageUuid?: string; toolName?: string; toolUseId?: string; originalToolUseId?: string; parentToolUseId?: string }
  | { type: 'content_delta'; text?: string; toolInput?: string; toolUseId?: string; messageUuid?: string }
  | { type: 'tool_use_complete'; toolName: string; toolUseId: string; messageUuid?: string; originalToolUseId?: string; input: unknown; parentToolUseId?: string }
  | { type: 'tool_result'; toolUseId: string; sourceToolAssistantUUID?: string; originalToolUseId?: string; content: unknown; isError: boolean; parentToolUseId?: string }

export type ServerMessage =
  | RuntimeTurnMessage
  | {
      type: 'connected'
      sessionId: string
      stopTurnId?: string | null
      teamStopApproval?: boolean
      inputAttemptIds?: boolean
      clearReceipts?: boolean
      runtimeRequestIds?: boolean
    }
  | { type: 'stop_accepted' }
  | { type: 'antigravity_session'; state: 'available' | 'active' | 'resume' | 'failed'; modelId?: string; repositoryLaunch?: boolean; workDir?: string; image?: boolean; localSkills?: boolean; snapshot?: RuntimeSnapshot; canConfigure?: boolean; configStatus?: 'applied' | 'deferred' | 'failed' }
  | { type: 'native_agent_session'; state: 'available' | 'active' | 'resume' | 'failed'; providerId?: string; modelId?: string; workDir?: string; pendingMessageUuid?: string; reason?: 'unavailable' | 'provider' | 'binding' | 'startup' | 'history'; repositoryLaunch?: boolean }
  | { type: 'native_delivery'; messageUuid: string; state: 'not_sent' | 'unknown' | 'accepted' | 'consumed' | 'completed' | 'cancelled' | 'error'; recovered?: boolean }
  | {
      type: 'session_state'
      turnState: 'running' | 'idle'
      stopTurnId?: string | null
      activeBackgroundTaskIds?: string[]
    }
  | {
      type: 'agent_run_event'
      runAgentId: string
      streamId: string
      targetAgentId: string
      targetAgentScopeId?: string
      event: AgentRunStreamMessage
    }
  | ContentStreamMessage
  | {
      type: 'permission_request'
      requestId: string
      /** Opaque identity issued by the current SDK request owner. */
      requestInstanceId?: string
      /** Submission is blocked while delivery or the owner is uncertain. */
      submitting?: boolean
      /** Confirmed refusals for this still-pending plan, including coalesced decisions. */
      rejectedInputAttemptIds?: string[]
      toolName: string
      toolUseId?: string
      parentToolUseId?: string
      allowAlwaysLabel?: string | null
      input: unknown
      description?: string
      displayName?: string
      /** Source identity when provided by the SDK or a managed worker. */
      agentId?: string
      /** Present on questions supporting attachment receipts. Null means no confirmed rejection. */
      rejectedAttachmentAttemptId?: string | null
      /** Server epoch milliseconds; null cancels a previously announced automatic-answer timer. */
      autoAnswerDeadline?: number | null
    }
  | {
      type: 'computer_use_permission_request'
      requestId: string
      request: ComputerUsePermissionRequest
    }
  | {
      type: 'permission_resolved'
      requestId: string
      requestInstanceId?: string
      permissionType: 'tool' | 'computer_use'
      allowed?: boolean
    }
  | {
      type: 'permission_requests_snapshot'
      toolRequestIds: string[]
      computerUseRequestIds: string[]
      turnActive: boolean
    }
  | { type: 'input_committed'; messageUuid: string; replyAnchor: string | null }
  | { type: 'input_turn_start'; messageUuids: string[] }
  | { type: 'input_turn_snapshot'; messageUuids: string[] }
  | { type: 'browser_activity'; sessionId: string; activities: import('../services/browserUseService.js').BrowserSummary[] }
  | {
      type: 'user_message_replay'
      messageUuid?: string
      expertise?: ExpertiseSelection
      guideId?: string
      attachmentRequestId?: string
      content: string
      sessionReferences?: { sessionId: string }[]
      scheduledTask?: ScheduledTaskMetadata
      collaboration?: { sourceSessionId: string; messageId?: string }
      promptCommand?: { xml: string; selectedCommand: PromptCommandSelection; commandMaterials?: PromptCommandMaterials }
    }
  | { type: 'message_complete'; usage: TokenUsage; usageScope?: 'turn' | 'unavailable'; timing?: TurnTiming; scheduledTask?: ScheduledTaskMetadata; fastModeStatus?: FastModeStatus }
  /**
   * `text` is a fragment when the CLI streams `thinking_delta`, and a whole block when
   * it hands over a finished `thinking` block. The client has to concatenate the first
   * kind and separate the second, so the emit site says which it is instead of leaving
   * the renderer to guess from content.
   */
  | { type: 'thinking'; text: string; complete?: boolean }
  | { type: 'status'; state: ChatState; stopTurnId?: string | null; clientMessageId?: string; verb?: string; attemptStart?: boolean; compactProgress?: { outputChars: number } }
  | (RuntimeConfig & {
      type: typeof RUNTIME_CONFIG_APPLIED_EVENT
      runtimeRequestId?: string
      requestedConfig?: RuntimeConfig
      configVersion?: number
    })
  | { type: typeof CLI_RUNTIME_APPLIED_EVENT; cliRuntimeId: 'bundled' | 'installed' }
  // CLI 是权限模式的唯一真相来源。当 CLI 内部 mode 变化（如 ExitPlanMode 后
  // 恢复到进入 plan 前的模式、Shift+Tab 切换）时，把新模式回传给前端，让桌面端
  // 选择器与 CLI 保持同步，而不是停留在本地影子值上。
  | { type: 'permission_mode_changed'; mode: PermissionMode }
  | {
      type: 'api_retry'
      attempt: number
      maxRetries: number
      retryDelayMs: number
      errorStatus: number | null
      errorType?: string
      errorMessage?: string
      requestId?: string
    }
  // 流式请求失败、CLI 已降级为非流式重试。非流式响应要等完整生成才返回，
  // 期间没有任何增量输出，前端据此显示"慢速模式"轻提示而不是裸转圈。
  | { type: 'streaming_fallback'; cause: StreamingFallbackCause }
  // Only a definite rejection makes a submitted decision safe to retry.
  | { type: 'error'; message: string; code: string; clearRequestId?: string; clientMessageId?: string; runtimeRequestId?: string; guideId?: string; replyAnchor?: string | null; retryable?: boolean; businessErrorCode?: string; requestId?: string; requestInstanceId?: string; permissionType?: 'tool' | 'computer_use'; approvalOutcome?: 'rejected' | 'uncertain'; inputAttemptId?: string; rejectedInputAttemptIds?: string[]; attachmentAttemptId?: string }
  | { type: 'background_task_stop_failed'; taskId: string; message: string }
  | { type: 'system_notification'; subtype: string; message?: string; data?: unknown; clearRequestId?: string }
  | { type: 'pong' }
  | { type: 'team_update'; teamName: string; members: TeamMemberStatus[]; incarnationId?: string; leadSessionId?: string; createdAt?: number }
  | { type: 'team_plan_updated'; teamName: string; sessionId: string; planId: string; incarnationId: string; revision: number; state: string }
  | { type: 'team_created'; teamName: string; incarnationId?: string; leadSessionId?: string; createdAt?: number }
  | { type: 'team_workbench_updated'; teamName: string; incarnationId?: string; leadSessionId?: string; createdAt?: number }
  | { type: 'team_deleted'; teamName: string; incarnationId?: string; leadSessionId?: string; createdAt?: number }
  | { type: 'task_update'; taskId: string; status: string; progress?: string }
  | { type: 'session_title_updated'; sessionId: string; title: string }
  /** Predicted next user prompt for the composer; sent after a turn ends. */
  | { type: 'prompt_suggestion'; suggestion: string }
  | { type: 'theme_preview'; draft: import('../services/themeSchema.js').ThemeManifest | null }

export type AgentRunStreamMessage =
  | ContentStreamMessage
  | { type: 'thinking'; text: string; complete?: boolean }
  | { type: 'status'; state: ChatState; verb?: string; attemptStart?: boolean; compactProgress?: { outputChars: number } }
  | { type: 'api_retry'; attempt: number; maxRetries: number; retryDelayMs: number; errorStatus: number | null; errorType?: string; errorMessage?: string; requestId?: string }
  | { type: 'streaming_fallback'; cause: StreamingFallbackCause }
  | { type: 'error'; message: string; code: string; retryable?: boolean; businessErrorCode?: string }

export type TokenUsage = {
  input_tokens: number
  output_tokens: number
  cache_read_tokens?: number
  cache_creation_tokens?: number
}

/**
 * Generation timings for one turn, in milliseconds.
 *
 * `duration_ms` is wall clock and therefore includes tool execution; `duration_api_ms` covers
 * only the API requests but includes prefill. `decode_ms` is the span over which the model was
 * actually emitting tokens — it excludes both — and is the right denominator for tokens/sec.
 * `ttft_ms` is carried so a client can explain the gap between `duration_api_ms` and `decode_ms`.
 *
 * Absent when the turn produced no timed stream; never treat a missing value as zero seconds.
 */
export type TurnTiming = {
  duration_ms: number
  duration_api_ms: number
  ttft_ms: number
  decode_ms: number
}

export type ChatState = 'idle' | 'thinking' | 'compacting' | 'tool_executing' | 'streaming' | 'permission_pending'

// 与 CLI 的 streaming_fallback cause 对齐；unknown 兜底未来新增的 cause 值，
// 避免新 CLI + 旧 server 组合下丢消息。
export type StreamingFallbackCause = 'watchdog' | 'stream_error' | '404_stream_creation' | 'stream_retry' | 'unknown'

export type TeamMemberStatus = {
  agentId: string
  role: string
  status: 'running' | 'idle' | 'completed' | 'error'
  /**
   * Omitted when the watcher cannot tell, so a receiver keeps whatever the last
   * full team read established rather than being told the member went quiet.
   */
  activity?: 'active' | 'idle' | 'exited' | 'stopped' | 'restarting' | 'unknown'
  currentTask?: string
  /**
   * Why the member's last turn failed; `null` says it has recovered. Only the
   * process-backed (desktop) runtime records it.
   */
  lastError?: string | null
  /** A pending automatic continuation after a transient provider failure; `null` once settled. */
  autoRetry?: { attempt: number; max: number; nextAt: number } | null
}

export type ComputerUseGrantFlags = {
  clipboardRead: boolean
  clipboardWrite: boolean
  systemKeyCombos: boolean
}

export type ComputerUseResolvedApp = {
  bundleId: string
  displayName: string
  path?: string
  iconDataUrl?: string
}

export type ComputerUseResolvedAppRequest = {
  requestedName: string
  resolved?: ComputerUseResolvedApp
  isSentinel: boolean
  alreadyGranted: boolean
  proposedTier: 'read' | 'click' | 'full'
}

export type ComputerUsePermissionRequest = {
  requestId: string
  reason: string
  apps: ComputerUseResolvedAppRequest[]
  requestedFlags: Partial<ComputerUseGrantFlags>
  screenshotFiltering: 'native' | 'none'
  tccState?: {
    accessibility: boolean
    screenRecording: boolean
  }
  willHide?: Array<{ bundleId: string; displayName: string }>
  autoUnhideEnabled?: boolean
}

export type ComputerUsePermissionResponse = {
  granted: Array<{
    bundleId: string
    displayName: string
    grantedAt: number
    tier?: 'read' | 'click' | 'full'
  }>
  denied: Array<{
    bundleId: string
    reason: 'user_denied' | 'not_installed'
  }>
  flags: ComputerUseGrantFlags
  userConsented?: boolean
}

// ============================================================================
// Internal types
// ============================================================================

export type WebSocketSession = {
  sessionId: string
  connectedAt: number
  abortController?: AbortController
  isGenerating: boolean
}
