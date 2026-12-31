import type { APIError } from '@anthropic-ai/sdk'
import type {
  BetaContentBlock,
  BetaRawMessageStreamEvent,
  BetaToolUseBlock,
} from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import type { UUID } from 'node:crypto'
import type { BusinessErrorCode } from '../constants/businessErrors.js'
import type { SDKAPIRetryMessage, SDKAssistantMessage, SDKAssistantMessageError } from '../entrypoints/sdk/coreTypes.js'
import type { ExpertiseSelection } from '../shared/expertise.js'
import type { PromptCommandMaterials, PromptCommandSelection } from '../shared/promptCommand.js'
import type { Progress } from '../Tool.js'
import type { BranchAction, CommitKind, PrAction } from '../tools/shared/gitOperationTracking.js'
import type { Attachment } from '../utils/attachments.js'
import type { StreamingFallbackCause } from '../utils/messages.js'
import type { ScheduledTaskMetadata } from '../utils/scheduledTaskMessage.js'
import type { HookProgress } from './hooks.js'
import type { PermissionMode } from './permissions.js'

type MessageBase = {
  uuid: UUID
  timestamp: string
  isMeta?: boolean
}

export type MessageOrigin =
  | { kind: 'human' }
  | { kind: 'coordinator' }
  | { kind: 'channel'; server: string }
  | { kind: 'task-notification'; producer?: string }

export type PartialCompactDirection = 'from' | 'up_to'

export type UserMessage = MessageBase & {
  type: 'user'
  message: { role: 'user'; content: string | ContentBlockParam[] }
  origin?: MessageOrigin
  scheduledTask?: ScheduledTaskMetadata
  expertise?: ExpertiseSelection
  selectedCommand?: PromptCommandSelection
  commandMaterials?: PromptCommandMaterials
  permissionMode?: PermissionMode
  isVisibleInTranscriptOnly?: true
  isSynthetic?: boolean
  isVirtual?: true
  isCompactSummary?: true
  planContent?: string
  summarizeMetadata?: {
    messagesSummarized: number
    userContext?: string
    direction?: PartialCompactDirection
  }
  toolUseResult?: unknown
  sourceToolUseID?: string
  sourceToolAssistantUUID?: UUID
  mcpMeta?: {
    _meta?: Record<string, unknown>
    structuredContent?: Record<string, unknown>
  }
  imagePasteIds?: number[]
}

type AssistantPayload = SDKAssistantMessage['message']

export type AssistantMessage = MessageBase & {
  type: 'assistant'
  message: AssistantPayload
  /** Original tool issuer when the SDK split this block into a separate row. */
  sourceToolAssistantUUID?: UUID
  requestId?: string
  sourceModel?: string
  advisorModel?: string
  isVirtual?: true
  isApiErrorMessage?: boolean
  apiError?: 'max_output_tokens'
  error?: SDKAssistantMessageError
  errorDetails?: string
  businessErrorCode?: BusinessErrorCode
  durationMs?: number
  ttftMs?: number
  decodeMs?: number
  otps?: number
  research?: unknown
}

export type AttachmentMessage<T extends Attachment = Attachment> = MessageBase & {
  type: 'attachment'
  attachment: T
}

export type ProgressMessage<P extends Progress = Progress> = MessageBase & {
  type: 'progress'
  toolUseID: string
  parentToolUseID: string
  data: P
}

export type HookResultMessage = ProgressMessage<HookProgress> | AttachmentMessage

export type SystemMessageLevel = 'info' | 'suggestion' | 'warning' | 'error'
type SystemEntry<Subtype extends string> = MessageBase & {
  type: 'system'
  subtype: Subtype
  level?: SystemMessageLevel
  content?: string
}

export type SystemInformationalMessage = SystemEntry<'informational'> & {
  content: string
  toolUseID?: string
  preventContinuation?: boolean
}

export type SystemLocalCommandMessage = SystemEntry<'local_command'> & { content: string }
export type SystemThinkingMessage = SystemEntry<'thinking'>
export type SystemPermissionRetryMessage = SystemEntry<'permission_retry'> & { content: string; commands: string[] }
export type SystemBridgeStatusMessage = SystemEntry<'bridge_status'> & {
  content: string
  url: string
  upgradeNudge?: string
}
export type SystemScheduledTaskFireMessage = SystemEntry<'scheduled_task_fire'> & { content: string }
export type SystemAwaySummaryMessage = SystemEntry<'away_summary'> & { content: string }
export type SystemMemorySavedMessage = SystemEntry<'memory_saved'> & {
  writtenPaths: string[]
  teamCount?: number
  verb?: 'Improved'
}
export type SystemAgentsKilledMessage = SystemEntry<'agents_killed'>
export type SystemFileSnapshotMessage = SystemEntry<'file_snapshot'> & {
  content: string
  snapshotFiles: { key: string; path: string; content: string }[]
}

export type StopHookInfo = {
  command: string
  promptText?: string
  durationMs?: number
}

export type SystemStopHookSummaryMessage = SystemEntry<'stop_hook_summary'> & {
  hookCount: number
  hookInfos: StopHookInfo[]
  hookErrors: string[]
  preventedContinuation: boolean
  stopReason?: string
  hasOutput: boolean
  toolUseID?: string
  hookLabel?: string
  totalDurationMs?: number
}

export type SystemTurnDurationMessage = SystemEntry<'turn_duration'> & {
  durationMs: number
  budgetTokens?: number
  budgetLimit?: number
  budgetNudges?: number
  messageCount?: number
}

export type SystemApiMetricsMessage = SystemEntry<'api_metrics'> & {
  ttftMs: number
  otps: number
  isP50?: boolean
  hookDurationMs?: number
  turnDurationMs?: number
  toolDurationMs?: number
  classifierDurationMs?: number
  toolCount?: number
  hookCount?: number
  classifierCount?: number
  configWriteCount?: number
}

export type CompactMetadata = {
  trigger: 'manual' | 'auto'
  preTokens: number
  userContext?: string
  messagesSummarized?: number
  preservedSegment?: { headUuid: UUID; anchorUuid: UUID; tailUuid: UUID }
  preCompactDiscoveredTools?: string[]
}

export type SystemCompactBoundaryMessage = SystemEntry<'compact_boundary'> & {
  content: string
  compactMetadata: CompactMetadata
  logicalParentUuid?: UUID | null
}

export type SystemMicrocompactBoundaryMessage = SystemEntry<'microcompact_boundary'> & {
  content: string
  microcompactMetadata: {
    trigger: 'auto'
    preTokens: number
    tokensSaved: number
    compactedToolIds: string[]
    clearedAttachmentUUIDs: string[]
  }
}

export type SystemAPIErrorMessage = SystemEntry<'api_error'> & {
  error: APIError
  cause?: Error
  retryInMs: number
  retryAttempt: number
  maxRetries: number
}

export type SystemStreamingFallbackMessage = SystemEntry<'streaming_fallback'> & {
  content: string
  cause: StreamingFallbackCause
}

export type SystemMessage =
  | SystemInformationalMessage
  | SystemLocalCommandMessage
  | SystemThinkingMessage
  | SystemPermissionRetryMessage
  | SystemBridgeStatusMessage
  | SystemScheduledTaskFireMessage
  | SystemAwaySummaryMessage
  | SystemMemorySavedMessage
  | SystemAgentsKilledMessage
  | SystemFileSnapshotMessage
  | SystemStopHookSummaryMessage
  | SystemTurnDurationMessage
  | SystemApiMetricsMessage
  | SystemCompactBoundaryMessage
  | SystemMicrocompactBoundaryMessage
  | SystemAPIErrorMessage
  | SystemStreamingFallbackMessage
  | (SystemEntry<'api_retry'> & Omit<SDKAPIRetryMessage, 'session_id'>)

export type Message = UserMessage | AssistantMessage | AttachmentMessage | ProgressMessage | SystemMessage

// Stream events and removals are consumed during a turn and never appended as messages.
export type StreamEvent = { type: 'stream_event'; event: Readonly<BetaRawMessageStreamEvent>; ttftMs?: number }
export type RequestStartEvent = { type: 'stream_request_start' }
export type TombstoneMessage = { type: 'tombstone'; message: Message }
export type ToolUseSummaryMessage = MessageBase & {
  type: 'tool_use_summary'
  summary: string
  precedingToolUseIds: string[]
}

// Normalization splits content into one block per renderable row.
export type NormalizedAssistantMessage<Block extends BetaContentBlock = BetaContentBlock> =
  Omit<AssistantMessage, 'message'> & {
    message: Omit<AssistantPayload, 'content'> & { content: [Block] }
  }
export type NormalizedUserMessage = Omit<UserMessage, 'message'> & {
  message: { role: 'user'; content: [ContentBlockParam] }
}
export type NormalizedMessage =
  | NormalizedAssistantMessage
  | NormalizedUserMessage
  | AttachmentMessage
  | ProgressMessage
  | SystemMessage

export type GroupedToolUseMessage = Omit<MessageBase, 'uuid'> & {
  type: 'grouped_tool_use'
  uuid: `grouped-${UUID}`
  toolName: string
  messageId: AssistantPayload['id']
  messages: NormalizedAssistantMessage<BetaToolUseBlock>[]
  results: NormalizedUserMessage[]
  displayMessage: NormalizedAssistantMessage
}

export type CollapsibleMessage = NormalizedAssistantMessage | NormalizedUserMessage | GroupedToolUseMessage

export type CollapsedReadSearchGroup = MessageBase & {
  type: 'collapsed_read_search'
  messages: CollapsibleMessage[]
  displayMessage: CollapsibleMessage
  searchCount: number
  readCount: number
  listCount: number
  replCount: number
  memorySearchCount: number
  memoryReadCount: number
  memoryWriteCount: number
  teamMemorySearchCount?: number
  teamMemoryReadCount?: number
  teamMemoryWriteCount?: number
  readFilePaths: string[]
  searchArgs: string[]
  latestDisplayHint?: string
  mcpCallCount?: number
  mcpServerNames?: string[]
  bashCount?: number
  gitOpBashCount?: number
  commits?: { sha: string; kind: CommitKind }[]
  pushes?: { branch: string }[]
  branches?: { ref: string; action: BranchAction }[]
  prs?: { number: number; url?: string; action: PrAction }[]
  hookTotalMs?: number
  hookCount?: number
  hookInfos?: StopHookInfo[]
  relevantMemories?: { path: string; content: string; mtimeMs: number }[]
}

export type RenderableMessage =
  | Exclude<NormalizedMessage, ProgressMessage>
  | GroupedToolUseMessage
  | CollapsedReadSearchGroup
