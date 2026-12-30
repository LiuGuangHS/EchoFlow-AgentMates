// SDK Core Types - Common serializable types used by both SDK consumers and SDK builders.
// Wire fields are inferred from the internal schemas. Type-only imports
// keep the public constants independent of the validators at runtime.

import type { BetaMessage, BetaRawMessageStreamEvent } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type { MessageParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import type { UUID } from 'node:crypto'
import type { z } from 'zod/v4'
import type * as schemas from './coreSchemas.js'
import type { NonNullableUsage } from './sdkUtilityTypes.js'

// Re-export sandbox types for SDK consumers
export type {
  SandboxFilesystemConfig,
  SandboxIgnoreViolations,
  SandboxNetworkConfig,
  SandboxSettings,
} from '../sandboxTypes.js'

// Re-export utility types that can't be expressed as Zod schemas
export type { NonNullableUsage } from './sdkUtilityTypes.js'
export type { SessionInfo as SDKSessionInfo } from '../../utils/listSessionsImpl.js'

// Shared by the control schema and CLI handler without loading the agent.
export const PROMPT_OPTIMIZE_MAX_CHARS = 64_000

// Const arrays for runtime usage
export const HOOK_EVENTS = [
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'Notification',
  'UserPromptSubmit',
  'SessionStart',
  'SessionEnd',
  'Stop',
  'StopFailure',
  'SubagentStart',
  'SubagentStop',
  'PreCompact',
  'PostCompact',
  'PermissionRequest',
  'PermissionDenied',
  'Setup',
  'TeammateIdle',
  'TaskCreated',
  'TaskCompleted',
  'Elicitation',
  'ElicitationResult',
  'ConfigChange',
  'WorktreeCreate',
  'WorktreeRemove',
  'InstructionsLoaded',
  'CwdChanged',
  'FileChanged',
] as const

export const EXIT_REASONS = [
  'clear',
  'resume',
  'logout',
  'prompt_input_exit',
  'other',
  'bypass_permissions_disabled',
] as const

export type HookEvent = (typeof HOOK_EVENTS)[number]
export type ExitReason = (typeof EXIT_REASONS)[number]

type FromSchema<T extends () => z.ZodType> = z.infer<ReturnType<T>>

// With strictNullChecks off, Zod can infer nullable fields as optional.
// Require each key only on the union members that declare it.
type RequiredFields<T, Keys extends PropertyKey> = T extends unknown
  ? T & Required<Pick<T, Keys & keyof T>>
  : never

export type ModelUsage = FromSchema<typeof schemas.ModelUsageSchema>
export type ApiKeySource = FromSchema<typeof schemas.ApiKeySourceSchema>
export type ModelInfo = FromSchema<typeof schemas.ModelInfoSchema>
export type McpStdioServerConfig = FromSchema<typeof schemas.McpStdioServerConfigSchema>
export type McpSSEServerConfig = FromSchema<typeof schemas.McpSSEServerConfigSchema>
export type McpHttpServerConfig = FromSchema<typeof schemas.McpHttpServerConfigSchema>
export type McpSdkServerConfig = FromSchema<typeof schemas.McpSdkServerConfigSchema>
export type McpServerConfigForProcessTransport = FromSchema<
  typeof schemas.McpServerConfigForProcessTransportSchema
>
export type McpServerStatusConfig = FromSchema<typeof schemas.McpServerStatusConfigSchema>
export type McpServerStatus = FromSchema<typeof schemas.McpServerStatusSchema>
export type McpSetServersResult = FromSchema<typeof schemas.McpSetServersResultSchema>
export type PermissionMode = FromSchema<typeof schemas.PermissionModeSchema>
export type PermissionBehavior = FromSchema<typeof schemas.PermissionBehaviorSchema>
export type PermissionRuleValue = FromSchema<typeof schemas.PermissionRuleValueSchema>
export type PermissionUpdateDestination = FromSchema<typeof schemas.PermissionUpdateDestinationSchema>
export type PermissionUpdate = FromSchema<typeof schemas.PermissionUpdateSchema>
export type PermissionDecisionClassification = FromSchema<
  typeof schemas.PermissionDecisionClassificationSchema
>
export type PermissionResult = FromSchema<typeof schemas.PermissionResultSchema>
export type RewindFilesResult = FromSchema<typeof schemas.RewindFilesResultSchema>

export type AsyncHookJSONOutput = FromSchema<typeof schemas.AsyncHookJSONOutputSchema>
export type SyncHookJSONOutput = FromSchema<typeof schemas.SyncHookJSONOutputSchema>
export type HookJSONOutput = FromSchema<typeof schemas.HookJSONOutputSchema>
export type HookInput = RequiredFields<
  FromSchema<typeof schemas.HookInputSchema>,
  'custom_instructions'
>
type InputFor<Event extends HookInput['hook_event_name']> = Extract<
  HookInput,
  { hook_event_name: Event }
>

export type PreToolUseHookInput = InputFor<'PreToolUse'>
export type PostToolUseHookInput = InputFor<'PostToolUse'>
export type PostToolUseFailureHookInput = InputFor<'PostToolUseFailure'>
export type PermissionDeniedHookInput = InputFor<'PermissionDenied'>
export type NotificationHookInput = InputFor<'Notification'>
export type UserPromptSubmitHookInput = InputFor<'UserPromptSubmit'>
export type SessionStartHookInput = InputFor<'SessionStart'>
export type SessionEndHookInput = InputFor<'SessionEnd'>
export type StopHookInput = InputFor<'Stop'>
export type StopFailureHookInput = InputFor<'StopFailure'>
export type SubagentStartHookInput = InputFor<'SubagentStart'>
export type SubagentStopHookInput = InputFor<'SubagentStop'>
export type PreCompactHookInput = InputFor<'PreCompact'>
export type PostCompactHookInput = InputFor<'PostCompact'>
export type PermissionRequestHookInput = InputFor<'PermissionRequest'>
export type SetupHookInput = InputFor<'Setup'>
export type TeammateIdleHookInput = InputFor<'TeammateIdle'>
export type TaskCreatedHookInput = InputFor<'TaskCreated'>
export type TaskCompletedHookInput = InputFor<'TaskCompleted'>
export type ElicitationHookInput = InputFor<'Elicitation'>
export type ElicitationResultHookInput = InputFor<'ElicitationResult'>
export type ConfigChangeHookInput = InputFor<'ConfigChange'>
export type WorktreeCreateHookInput = InputFor<'WorktreeCreate'>
export type WorktreeRemoveHookInput = InputFor<'WorktreeRemove'>
export type InstructionsLoadedHookInput = InputFor<'InstructionsLoaded'>
export type CwdChangedHookInput = InputFor<'CwdChanged'>
export type FileChangedHookInput = InputFor<'FileChanged'>

export type SDKStatus = FromSchema<typeof schemas.SDKStatusSchema>
export type SDKAssistantMessageError = FromSchema<typeof schemas.SDKAssistantMessageErrorSchema>
export type SDKRateLimitInfo = FromSchema<typeof schemas.SDKRateLimitInfoSchema>
export type SDKPermissionDenial = FromSchema<typeof schemas.SDKPermissionDenialSchema>

// Restore UUID placeholders, including the preserved segment of a compaction.
type WithUUIDs<T> = T extends { subtype: 'local_command' } ? T : {
  [K in keyof T]: K extends 'uuid' | 'sourceToolAssistantUUID' | 'head_uuid' | 'anchor_uuid' | 'tail_uuid'
    ? UUID
    : K extends 'compact_metadata' | 'preserved_segment'
      ? WithUUIDs<T[K]>
      : T[K]
}

type WireMessage = WithUUIDs<
  RequiredFields<
    FromSchema<typeof schemas.SDKMessageSchema>,
    'parent_tool_use_id' | 'stop_reason' | 'status' | 'error_status'
  >
>

export type SDKUserMessage = Extract<WireMessage, { type: 'user', isReplay?: false }> & {
  message: MessageParam
}
export type SDKUserMessageReplay = Extract<WireMessage, { type: 'user', isReplay: true }> & {
  message: MessageParam
}
export type SDKAssistantMessage = Extract<WireMessage, { type: 'assistant' }> & {
  // Local providers and older transcripts can omit response-only SDK metadata.
  message: Pick<BetaMessage, 'role' | 'content'> & Partial<BetaMessage>
}
export type SDKAPIRetryMessage = Extract<WireMessage, { subtype: 'api_retry' }>
export type SDKSystemMessage = Extract<WireMessage, { type: 'system', subtype: 'init' }>
export type SDKStatusMessage = Extract<WireMessage, { type: 'system', subtype: 'status' }>
export type SDKLocalCommandMessage = Extract<WireMessage, { subtype: 'local_command' }>
export type SDKLocalCommandOutputMessage = Extract<WireMessage, { subtype: 'local_command_output' }>
export type SDKCompactBoundaryMessage = Extract<WireMessage, { subtype: 'compact_boundary' }>
export type SDKToolProgressMessage = Extract<WireMessage, { type: 'tool_progress' }>
export type SDKPartialAssistantMessage = Extract<WireMessage, { type: 'stream_event' }> & {
  event: BetaRawMessageStreamEvent
}
export type SDKResultMessage = Extract<WireMessage, { type: 'result' }> & {
  usage: NonNullableUsage
}
export type SDKResultSuccess = Extract<SDKResultMessage, { subtype: 'success' }>
export type SDKResultError = Exclude<SDKResultMessage, SDKResultSuccess>

// Replace only the wire variants that contain external API placeholders.
export type SDKMessage =
  | Exclude<WireMessage, { type: 'user' | 'assistant' | 'stream_event' | 'result' }>
  | SDKUserMessage
  | SDKUserMessageReplay
  | SDKAssistantMessage
  | SDKPartialAssistantMessage
  | SDKResultMessage
